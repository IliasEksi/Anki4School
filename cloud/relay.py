"""Relay between the phone and the PC tab.

The PC tab (the only thing that can reach AnkiConnect) creates a pairing
session with the install's token and shows its phone secret as a QR code. The
phone uploads page photos with that secret; the service extracts the cards and
keeps the TSV (never the image) as a pending scan until the PC tab collects
and acknowledges it.

The two secrets are HMACs of the session id and role under a server key
(RELAY_SIGNING_KEY), so they are never stored, and a wrong or made-up secret
is rejected without reading the store: only real pairings cause store reads.
Changing the key unpairs every PC tab and phone.

Storage is Firestore on Cloud Run (RELAY_STORE=firestore) and process memory
for tests and local development. Expired documents are filtered on read; on
Firestore, TTL policies on expires_at (infra/firestore.tf) delete them.
"""

from __future__ import annotations

import base64
import copy
import hashlib
import hmac
import logging
import os
import re
import secrets
import threading
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException

logger = logging.getLogger("wortkarten.relay")

SESSION_LIFETIME = timedelta(days=30)
SCAN_LIFETIME = timedelta(hours=24)
# pc_seen_at / phone_seen_at (and the session's expiry) are rewritten at most
# this often, so the PC tab's polls are reads, not writes.
SEEN_WRITE_INTERVAL = timedelta(seconds=30)
# A phone cannot pile up more pages than this before the PC collects them.
MAX_PENDING_SCANS = 50
# Pairing sessions one install keeps; creating another ends the least recently
# used one (its PC tab pairs again by itself, its phone must scan the new code).
MAX_SESSIONS_PER_INSTALL = 5
SESSION_ID = re.compile(r"[0-9a-f]{32}")
SCAN_ID = re.compile(r"[0-9a-f]{32}")
ROLES = ("pc", "phone")


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


_signing_key: bytes | None = None
_key_lock = threading.Lock()


def signing_key() -> bytes:
    """RELAY_SIGNING_KEY (Secret Manager on Cloud Run). Without it, local
    development gets a random key per process; Cloud Run refuses to pair."""
    global _signing_key
    with _key_lock:
        if _signing_key is None:
            configured = os.getenv("RELAY_SIGNING_KEY", "").strip()
            if len(configured) >= 32:
                _signing_key = configured.encode("utf-8")
            elif os.getenv("K_SERVICE"):
                raise HTTPException(status_code=503, detail="Pairing is not configured on this service (RELAY_SIGNING_KEY).")
            else:
                logger.warning("RELAY_SIGNING_KEY is not set: using a random key, so pairings end when this process stops.")
                _signing_key = secrets.token_bytes(32)
        return _signing_key


def session_secret(session_id: str, role: str) -> str:
    mac = hmac.new(signing_key(), f"wortkarten-relay:{role}:{session_id}".encode("ascii"), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(mac).decode("ascii").rstrip("=")


def iso(value: datetime | None) -> str | None:
    return value.astimezone(timezone.utc).isoformat() if value else None


class MemoryStore:
    """Process-local store: tests and single-process local development only."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sessions: dict[str, dict] = {}
        self._scans: dict[str, dict[str, dict]] = {}

    def create_session(self, session_id: str, data: dict) -> None:
        with self._lock:
            self._sessions[session_id] = copy.deepcopy(data)
            self._scans[session_id] = {}

    def get_session(self, session_id: str) -> dict | None:
        with self._lock:
            session = self._sessions.get(session_id)
            return copy.deepcopy(session) if session is not None else None

    def update_session(self, session_id: str, fields: dict) -> None:
        with self._lock:
            if session_id in self._sessions:
                self._sessions[session_id].update(copy.deepcopy(fields))

    def list_sessions(self, install: str) -> list[dict]:
        with self._lock:
            return [{**copy.deepcopy(data), "id": session_id} for session_id, data in self._sessions.items() if data["install"] == install]

    def delete_session(self, session_id: str) -> None:
        with self._lock:
            self._sessions.pop(session_id, None)
            self._scans.pop(session_id, None)

    def add_scan(self, session_id: str, scan_id: str, data: dict) -> None:
        with self._lock:
            self._scans.setdefault(session_id, {})[scan_id] = copy.deepcopy(data)

    def list_scans(self, session_id: str, limit: int) -> list[dict]:
        with self._lock:
            scans = [{**copy.deepcopy(data), "id": scan_id} for scan_id, data in self._scans.get(session_id, {}).items()]
        scans.sort(key=lambda scan: scan["created_at"])
        return scans[:limit]

    def delete_scan(self, session_id: str, scan_id: str) -> None:
        with self._lock:
            self._scans.get(session_id, {}).pop(scan_id, None)


class FirestoreStore:
    """sessions/{session_id} with a scans/{scan_id} subcollection."""

    def __init__(self) -> None:
        from google.cloud import firestore

        self._db = firestore.Client(project=os.getenv("GOOGLE_CLOUD_PROJECT") or None)

    def _session(self, session_id: str):
        return self._db.collection("sessions").document(session_id)

    def create_session(self, session_id: str, data: dict) -> None:
        self._session(session_id).create(data)

    def get_session(self, session_id: str) -> dict | None:
        snapshot = self._session(session_id).get()
        return snapshot.to_dict() if snapshot.exists else None

    def update_session(self, session_id: str, fields: dict) -> None:
        self._session(session_id).update(fields)

    def list_sessions(self, install: str) -> list[dict]:
        from google.cloud.firestore_v1.base_query import FieldFilter

        query = self._db.collection("sessions").where(filter=FieldFilter("install", "==", install))
        return [{**snapshot.to_dict(), "id": snapshot.id} for snapshot in query.stream()]

    def delete_session(self, session_id: str) -> None:
        # Its pending scans stay until their own TTL (24 h); nothing can read them.
        self._session(session_id).delete()

    def add_scan(self, session_id: str, scan_id: str, data: dict) -> None:
        self._session(session_id).collection("scans").document(scan_id).create(data)

    def list_scans(self, session_id: str, limit: int) -> list[dict]:
        query = self._session(session_id).collection("scans").order_by("created_at").limit(limit)
        return [{**snapshot.to_dict(), "id": snapshot.id} for snapshot in query.stream()]

    def delete_scan(self, session_id: str, scan_id: str) -> None:
        self._session(session_id).collection("scans").document(scan_id).delete()


_store = None
_store_lock = threading.Lock()


def get_store():
    global _store
    with _store_lock:
        if _store is None:
            kind = os.getenv("RELAY_STORE", "memory").strip().lower()
            if kind == "firestore":
                _store = FirestoreStore()
            elif kind == "memory":
                if os.getenv("K_SERVICE"):
                    logger.warning("RELAY_STORE=memory on Cloud Run: scans are lost between instances. Set RELAY_STORE=firestore.")
                _store = MemoryStore()
            else:
                raise RuntimeError(f"RELAY_STORE must be 'firestore' or 'memory' (got '{kind}').")
        return _store


def create_session(store, install: str) -> dict:
    # Keep at most MAX_SESSIONS_PER_INSTALL live sessions, so a token holder
    # cannot pile up session documents: end the least recently used ones.
    now = utcnow()
    live = sorted((session for session in store.list_sessions(install) if session["expires_at"] > now), key=lambda session: session["expires_at"])
    for session in live[: max(0, len(live) - MAX_SESSIONS_PER_INSTALL + 1)]:
        store.delete_session(session["id"])
    session_id = uuid.uuid4().hex
    pc_secret = session_secret(session_id, "pc")
    phone_secret = session_secret(session_id, "phone")
    store.create_session(
        session_id,
        {
            "install": install,
            "created_at": now,
            "expires_at": now + SESSION_LIFETIME,
            "pc_seen_at": now,
            "phone_seen_at": None,
        },
    )
    return {"session_id": session_id, "pc_secret": pc_secret, "phone_secret": phone_secret}


def authenticate(store, session_id: str, authorization: str, role: str, installs: set[str]) -> dict:
    """The session if the bearer secret matches the role's secret, the session
    has not expired, and its install has not been revoked; otherwise a 401.
    The secret is checked first, without the store: guesses cost no reads."""
    if role not in ROLES:
        raise ValueError(role)
    unauthorized = HTTPException(status_code=401, detail="This pairing is no longer valid. Pair the phone again from the PC.")
    scheme, _, presented = authorization.partition(" ")
    if scheme.lower() != "bearer" or not presented or not SESSION_ID.fullmatch(session_id):
        raise unauthorized
    if not hmac.compare_digest(presented.encode("utf-8"), session_secret(session_id, role).encode("ascii")):
        raise unauthorized
    session = store.get_session(session_id)
    if not session or session["expires_at"] <= utcnow():
        raise unauthorized
    if session["install"] not in installs:
        raise HTTPException(status_code=401, detail="This install's access code was revoked. Ask for a new one and enter it on the PC.")
    return session


def touch(store, session_id: str, session: dict, role: str) -> None:
    """Records that the PC or the phone was seen and keeps the session alive."""
    now = utcnow()
    seen = session.get(f"{role}_seen_at")
    if seen is None or now - seen >= SEEN_WRITE_INTERVAL:
        store.update_session(session_id, {f"{role}_seen_at": now, "expires_at": now + SESSION_LIFETIME})
        session[f"{role}_seen_at"] = now


def pending_scans(store, session_id: str, limit: int) -> list[dict]:
    now = utcnow()
    return [scan for scan in store.list_scans(session_id, limit) if scan["expires_at"] > now]


def add_scan(
    store, session_id: str, tsv: str, rows_dropped: int, card_type: str, language_pair: str, pages: int = 1, page_kind: str | None = None
) -> str:
    if len(pending_scans(store, session_id, MAX_PENDING_SCANS)) >= MAX_PENDING_SCANS:
        raise HTTPException(status_code=429, detail="Too many pages are waiting for the PC. Open Wortkarten on the PC to collect them first.")
    scan_id = uuid.uuid4().hex
    now = utcnow()
    store.add_scan(
        session_id,
        scan_id,
        {
            "tsv": tsv,
            "rows_dropped": rows_dropped,
            "card_type": card_type,
            "language_pair": language_pair,
            "pages": pages,
            "page_kind": page_kind,
            "created_at": now,
            "expires_at": now + SCAN_LIFETIME,
        },
    )
    return scan_id


def scan_payload(scan: dict) -> dict:
    return {
        "id": scan["id"],
        "tsv": scan["tsv"],
        "rows_dropped": scan.get("rows_dropped", 0),
        "card_type": scan["card_type"],
        "language_pair": scan["language_pair"],
        "pages": scan.get("pages", 1),
        "page_kind": scan.get("page_kind"),
        "created_at": iso(scan["created_at"]),
    }
