from __future__ import annotations

import html
import ipaddress
import json
import re
import sqlite3
import socket
import sys
import threading
import uuid
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import urlparse

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.formparsers import MultiPartParser
from starlette.responses import JSONResponse

from app import config

APP_DIR = Path(__file__).resolve().parents[1]
DATA_DIR = config.data_dir()
DB_PATH = DATA_DIR / "wortkarten.sqlite3"
ANKI_URL = config.ANKI_URL
LANGUAGE_COLUMNS = {"en-de": "English", "fr-de": "French"}
MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_TSV_BYTES = 1024 * 1024
MAX_SCAN_BODY_BYTES = MAX_IMAGE_BYTES + 1024 * 1024
# The multipart parser otherwise rolls uploads larger than 1 MiB to a disk-backed
# temporary file. Keep accepted scan bodies below this in-memory spool threshold.
MultiPartParser.spool_max_size = MAX_SCAN_BODY_BYTES + 1
MODEL_NAME = "Wortkarten Vocabulary"
MODEL_FIELDS = ["German", "English", "French", "LanguagePair", "WortkartenID"]
QA_MODEL_NAME = "Wortkarten Q&A"
QA_MODEL_FIELDS = ["Front", "Back", "WortkartenID"]
# vocabulary: German <-> English/French pairs from a vocabulary list (two cards per note).
# qa: question -> answer cards from an ordinary textbook page (one card per note).
CardType = Literal["vocabulary", "qa"]
MAX_CELL_CHARS = {"vocabulary": 300, "qa": 500}
NOTE_MODELS = {
    "vocabulary": {
        "modelName": MODEL_NAME,
        "inOrderFields": MODEL_FIELDS,
        "cardTemplates": [
            {
                "Name": "German → English / French",
                "Front": '<div class="label">German</div><div class="word">{{German}}</div>',
                "Back": '{{FrontSide}}<hr id="answer"><div class="word">{{#English}}{{English}}{{/English}}{{#French}}{{French}}{{/French}}</div>',
            },
            {
                "Name": "English / French → German",
                "Front": '<div class="label">{{LanguagePair}}</div><div class="word">{{#English}}{{English}}{{/English}}{{#French}}{{French}}{{/French}}</div>',
                "Back": '{{FrontSide}}<hr id="answer"><div class="word">{{German}}</div>',
            },
        ],
        "css": ".card{font-family:Arial,sans-serif;text-align:center;color:#20251f;background:#faf9f5}.label{font-size:14px;color:#73786e}.word{font-size:30px;margin:20px}",
    },
    "qa": {
        "modelName": QA_MODEL_NAME,
        "inOrderFields": QA_MODEL_FIELDS,
        "cardTemplates": [
            {
                "Name": "Question → Answer",
                "Front": '<div class="question">{{Front}}</div>',
                "Back": '{{FrontSide}}<hr id="answer"><div class="answer">{{Back}}</div>',
            },
        ],
        "css": ".card{font-family:Arial,sans-serif;text-align:left;color:#20251f;background:#faf9f5;max-width:640px;margin:0 auto;padding:12px}.question{font-size:24px;line-height:1.35}.answer{font-size:22px;line-height:1.4}",
    },
}
HISTORY_DAYS = 30
LOCAL_HOSTNAMES = {"localhost", socket.gethostname().casefold()}
CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


@contextmanager
def connection():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB_PATH)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    try:
        yield db
        db.commit()
    finally:
        db.close()


def initialize_database() -> None:
    with connection() as db:
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS bridge_batches (
                id TEXT PRIMARY KEY,
                deck_name TEXT NOT NULL,
                language_pair TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'preview',
                consent_at TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS bridge_entries (
                id TEXT PRIMARY KEY,
                batch_id TEXT NOT NULL REFERENCES bridge_batches(id) ON DELETE CASCADE,
                german TEXT NOT NULL,
                other TEXT NOT NULL,
                language_pair TEXT NOT NULL,
                duplicate INTEGER NOT NULL DEFAULT 0,
                duplicate_note_id INTEGER,
                duplicate_note_fields TEXT NOT NULL DEFAULT '{}',
                state TEXT NOT NULL DEFAULT 'pending',
                anki_note_id INTEGER,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS anki_note_mappings (
                entry_id TEXT PRIMARY KEY,
                note_id INTEGER NOT NULL UNIQUE,
                deck_name TEXT NOT NULL,
                stable_id TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL
            );
            """
        )
        # Databases from before textbook pages have no card_type column; their
        # batches are all vocabulary. For qa batches language_pair is '' and the
        # entries' german/other columns hold the question/answer.
        columns = {row["name"] for row in db.execute("PRAGMA table_info(bridge_batches)")}
        if "card_type" not in columns:
            db.execute("ALTER TABLE bridge_batches ADD COLUMN card_type TEXT NOT NULL DEFAULT 'vocabulary'")


def prune_history() -> None:
    # Old previews are only needed for retries; Anki keeps the real notes.
    cutoff = (datetime.now(timezone.utc) - timedelta(days=HISTORY_DAYS)).isoformat()
    with connection() as db:
        db.execute("DELETE FROM bridge_batches WHERE created_at < ?", (cutoff,))


@asynccontextmanager
async def lifespan(_: FastAPI):
    initialize_database()
    prune_history()
    yield


app = FastAPI(title="Wortkarten local Anki bridge", version="0.2.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_origin_regex=r"http://(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|[a-zA-Z0-9-]+\.local):5173",
    allow_methods=["GET", "POST", "PUT", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


class ScanBodyLimit:
    def __init__(self, application):
        self.application = application

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope.get("path") != "/api/scans" or scope.get("method") != "POST":
            await self.application(scope, receive, send)
            return
        content_length = next((value for key, value in scope.get("headers", []) if key.lower() == b"content-length"), None)
        if content_length:
            try:
                if int(content_length) > MAX_SCAN_BODY_BYTES:
                    await JSONResponse({"detail": "The image upload is too large."}, status_code=413)(scope, receive, send)
                    return
            except ValueError:
                await JSONResponse({"detail": "Invalid Content-Length header."}, status_code=400)(scope, receive, send)
                return

        received = 0

        async def limited_receive():
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > MAX_SCAN_BODY_BYTES:
                    raise RequestBodyTooLarge
            return message

        try:
            await self.application(scope, limited_receive, send)
        except RequestBodyTooLarge:
            await JSONResponse({"detail": "The image upload is too large."}, status_code=413)(scope, receive, send)


class RequestBodyTooLarge(Exception):
    pass


app.add_middleware(ScanBodyLimit)


def is_loopback(address: str) -> bool:
    try:
        return ipaddress.ip_address(address).is_loopback
    except ValueError:
        return False


def allowed_host(host: str) -> bool:
    """Only loopback/private IP literals and local machine names may address the
    bridge. Rejecting other domain names blocks DNS-rebinding attacks."""
    host = host.rstrip(".").casefold()
    if not host:
        return False
    if host in LOCAL_HOSTNAMES or host.endswith(".local"):
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    # 100.64.0.0/10 (CGNAT) is not "private" to Python but is what Tailscale uses.
    return address.is_private or address.is_loopback or address in CGNAT_NETWORK


class CrossSiteGuard:
    def __init__(self, application):
        self.application = application

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            raw_host = dict(scope.get("headers", [])).get(b"host", b"").decode("latin-1")
            if not allowed_host(urlparse("//" + raw_host).hostname or ""):
                await JSONResponse({"detail": "Unknown host. Open the bridge by its IP address."}, status_code=400)(scope, receive, send)
                return
            client_host = (scope.get("client") or ("", 0))[0]
            if not config.load_settings().lan_access and not is_loopback(client_host):
                await JSONResponse({"detail": "Phone access is turned off. Turn it on in the bridge settings on the PC."}, status_code=403)(scope, receive, send)
                return
        if (
            scope["type"] == "http"
            and scope.get("method") in {"POST", "PUT", "PATCH", "DELETE"}
            and scope.get("path", "").startswith("/api/")
        ):
            headers = {key.lower(): value for key, value in scope.get("headers", [])}
            origin = headers.get(b"origin")
            if origin:
                origin_host = urlparse(origin.decode("latin-1")).hostname or ""
                request_host = urlparse("//" + headers.get(b"host", b"").decode("latin-1")).hostname or ""
                if origin_host != request_host:
                    await JSONResponse({"detail": "Cross-site requests are not allowed."}, status_code=403)(scope, receive, send)
                    return
            if headers.get(b"sec-fetch-site") == b"cross-site":
                await JSONResponse({"detail": "Cross-site requests are not allowed."}, status_code=403)(scope, receive, send)
                return
        await self.application(scope, receive, send)


app.add_middleware(CrossSiteGuard)

FRONTEND_DIST = APP_DIR.parent / "frontend" / "dist"
if getattr(sys, "frozen", False):
    FRONTEND_DIST = Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent)) / "frontend" / "dist"
if FRONTEND_DIST.is_dir():
    app.mount("/assets", StaticFiles(directory=FRONTEND_DIST / "assets"), name="frontend-assets")


@app.get("/", include_in_schema=False)
def frontend_index():
    index_path = FRONTEND_DIST / "index.html"
    if not index_path.is_file():
        raise HTTPException(status_code=404, detail="Frontend has not been built. Run npm run build in frontend/.")
    return FileResponse(index_path)


def private_addresses() -> list[str]:
    addresses = set()
    try:
        for result in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            address = result[4][0]
            if address.startswith(("10.", "192.168.")) or any(address.startswith(f"172.{octet}.") for octet in range(16, 32)):
                addresses.add(address)
    except socket.gaierror:
        pass
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.connect(("192.0.2.1", 80))
        address = probe.getsockname()[0]
        probe.close()
        if address != "0.0.0.0":
            addresses.add(address)
    except OSError:
        pass
    return sorted(addresses)


def anki_request(action: str, params: dict | None = None, timeout: float = 5.0) -> object:
    try:
        response = httpx.post(
            ANKI_URL,
            json={"action": action, "version": 6, "params": params or {}},
            timeout=timeout,
        )
        response.raise_for_status()
        payload = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(
            status_code=503,
            detail="Cannot reach AnkiConnect. Open Anki Desktop and verify the AnkiConnect add-on is installed.",
        ) from exc
    if not isinstance(payload, dict) or payload.get("error") is not None:
        detail = payload.get("error") if isinstance(payload, dict) else "Invalid AnkiConnect response"
        raise HTTPException(status_code=502, detail=f"AnkiConnect error: {detail}")
    return payload.get("result")


def ensure_note_model(card_type: str = "vocabulary") -> None:
    spec = NOTE_MODELS[card_type]
    name = spec["modelName"]
    models = anki_request("modelNames")
    if not isinstance(models, list):
        raise HTTPException(status_code=502, detail="AnkiConnect returned an invalid note-model list.")
    if name in models:
        actual_fields = anki_request("modelFieldNames", {"modelName": name})
        if actual_fields != spec["inOrderFields"]:
            raise HTTPException(
                status_code=409,
                detail=f"The Anki note type '{name}' exists with incompatible fields. Rename or repair it in Anki before adding cards.",
            )
        return
    anki_request("createModel", spec)


def anki_quote(value: str) -> str:
    """Escapes a value for use inside a double-quoted Anki search term."""
    return re.sub(r'([\\"*_])', r"\\\1", value)


def normalize(value: str) -> str:
    plain = re.sub(r"<[^>]*>", " ", html.unescape(value))
    return " ".join(plain.casefold().split())


def card_columns(card_type: str, language_pair: str) -> tuple[str, str]:
    """The TSV header the extraction service answers with for this request."""
    if card_type == "qa":
        return ("Front", "Back")
    return ("German", LANGUAGE_COLUMNS[language_pair])


def parse_tsv(tsv: str, language_pair: str, card_type: str = "vocabulary") -> list[tuple[str, str]]:
    expected = card_columns(card_type, language_pair)
    max_cell = MAX_CELL_CHARS[card_type]
    rows = [line for line in tsv.replace("\r\n", "\n").replace("\r", "\n").split("\n") if line.strip()]
    if not rows:
        return []
    header = [cell.strip().lstrip("\ufeff") for cell in rows[0].split("\t")]
    if [cell.casefold() for cell in header] == [cell.casefold() for cell in expected]:
        rows = rows[1:]
    elif card_type == "vocabulary" and [cell.casefold() for cell in header] in (["german", "english"], ["german", "french"]):
        raise HTTPException(status_code=422, detail=f"The model returned the wrong language columns. Expected German and {expected[1]}.")
    elif card_type == "qa" and [cell.casefold() for cell in header] in (["german", "english"], ["german", "french"]):
        raise HTTPException(status_code=422, detail="The extraction service returned vocabulary instead of question cards. It may need an update to support textbook pages.")
    pairs: list[tuple[str, str]] = []
    seen = set()
    for line in rows:
        cells = line.split("\t")
        if len(cells) != 2:
            raise HTTPException(status_code=422, detail="The model response was not valid two-column TSV. Please try the scan again.")
        german, other = (cell.strip() for cell in cells)
        if not german or not other or len(german) > max_cell or len(other) > max_cell:
            raise HTTPException(status_code=422, detail="The model returned an empty or too-long card field.")
        key = (normalize(german), normalize(other))
        if key not in seen:
            seen.add(key)
            pairs.append((german, other))
    return pairs


def service_headers(base_url: str, token: str) -> dict:
    endpoint = urlparse(base_url)
    if endpoint.scheme != "https" and endpoint.hostname not in config.LOCAL_HOSTS:
        raise HTTPException(status_code=500, detail="The extraction service must use HTTPS.")
    return {"Authorization": f"Bearer {token}"}


def check_access(base_url: str, token: str) -> str:
    """Asks the service which install a token belongs to; raises a user-facing error."""
    headers = service_headers(base_url, token)
    try:
        response = httpx.get(f"{base_url}/whoami", headers=headers, timeout=15.0)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"Could not reach the extraction service at {urlparse(base_url).hostname}. Check the PC's internet connection.") from exc
    if response.status_code in (401, 403):
        raise HTTPException(status_code=422, detail="The extraction service did not accept this access code. Ask for a new one.")
    try:
        response.raise_for_status()
        install = response.json().get("install")
    except (httpx.HTTPError, ValueError, AttributeError) as exc:
        raise HTTPException(status_code=502, detail="The extraction service gave an unexpected answer. Try again later.") from exc
    return str(install or "")


def extract_tsv(image: bytes, filename: str, content_type: str, language_pair: str, card_type: str = "vocabulary") -> str:
    base_url = config.load_settings().extraction_url
    token = config.get_token()
    if not base_url or not token:
        raise HTTPException(status_code=503, detail="This bridge is not set up yet. Enter the access code in the settings on the PC.")
    headers = service_headers(base_url, token)
    fields = {"card_type": card_type, "format": "tsv"}
    if card_type == "vocabulary":
        fields["language_pair"] = language_pair
    try:
        response = httpx.post(
            f"{base_url}/extract",
            data=fields,
            files={"image": ("workbook-page" + {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}.get(content_type, ""), image, content_type)},
            headers=headers,
            timeout=110.0,
        )
        if response.status_code == 429:
            raise HTTPException(status_code=429, detail="The extraction service is rate-limiting this PC. Wait a minute and try again.")
        if response.status_code == 401:
            raise HTTPException(status_code=502, detail="The extraction service no longer accepts this PC's access code. Ask for a new code and enter it in the settings on the PC.")
        if response.status_code == 422 and card_type == "qa":
            # A service that predates card_type insists on a language_pair.
            raise HTTPException(status_code=502, detail="The extraction service does not support textbook pages yet. Ask for it to be updated.")
        response.raise_for_status()
        payload = response.json()
    except httpx.TimeoutException as exc:
        raise HTTPException(status_code=504, detail="The hosted extraction service timed out. No cards were added.") from exc
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(status_code=502, detail="The hosted extraction service could not process this page.") from exc
    tsv = payload.get("tsv") if isinstance(payload, dict) else None
    if not isinstance(tsv, str):
        raise HTTPException(status_code=502, detail="The extraction service returned an invalid response; expected a TSV string.")
    if len(tsv.encode("utf-8")) > MAX_TSV_BYTES:
        raise HTTPException(status_code=502, detail="The extraction service response exceeded the TSV size limit.")
    return tsv


def find_duplicates(deck_name: str, language_pair: str, pairs: list[tuple[str, str]], card_type: str = "vocabulary") -> list[dict | None]:
    notes = anki_request("findNotes", {"query": f'deck:"{anki_quote(deck_name)}"'})
    if not isinstance(notes, list):
        raise HTTPException(status_code=502, detail="AnkiConnect returned an invalid note search result.")
    if not notes:
        return [None] * len(pairs)
    infos = anki_request("notesInfo", {"notes": notes}, timeout=30.0)
    if not isinstance(infos, list):
        raise HTTPException(status_code=502, detail="AnkiConnect returned invalid note details.")
    # Field names (casefolded) holding the two sides of an existing note.
    first_field, other_field = (column.casefold() for column in card_columns(card_type, language_pair))

    result: list[dict | None] = []
    for german, other in pairs:
        matches = []
        for note in infos:
            fields = note.get("fields", {})
            field_values = {
                name.casefold(): (value.get("value", "") if isinstance(value, dict) else str(value))
                for name, value in fields.items()
            }
            existing_german = normalize(field_values.get(first_field, ""))
            existing_other = normalize(field_values.get(other_field, ""))
            # For foreign note types, compare the exact pair in any fields, but only
            # when both strings are present. This is conservative, not semantic.
            exact_pair = existing_german == normalize(german) and existing_other == normalize(other)
            if not exact_pair:
                values = {normalize(value) for value in field_values.values() if value}
                exact_pair = normalize(german) in values and normalize(other) in values
            if exact_pair:
                matches.append({"note_id": note.get("noteId"), "fields": {k: v for k, v in field_values.items() if k != "wortkartenid"}})
        result.append(matches[0] if len(matches) == 1 else ({"ambiguous": True, "matches": matches} if matches else None))
    return result


def entry_payload(row: sqlite3.Row) -> dict:
    duplicate_info = json.loads(row["duplicate_note_fields"])
    return {
        "id": row["id"],
        "german": row["german"],
        "other": row["other"],
        "language_pair": row["language_pair"],
        "duplicate": bool(row["duplicate"]),
        "duplicate_note_id": row["duplicate_note_id"],
        "duplicate_note_fields": duplicate_info,
        "state": row["state"],
    }


def duplicate_columns(duplicate: dict | None) -> tuple[int, int | None, str]:
    """Maps a find_duplicates result to (duplicate, duplicate_note_id, duplicate_note_fields)."""
    duplicate_obj = duplicate if isinstance(duplicate, dict) else {}
    ambiguous = bool(duplicate_obj.get("ambiguous"))
    return (
        int(bool(duplicate)),
        None if ambiguous or duplicate is None else duplicate_obj.get("note_id"),
        json.dumps(duplicate_obj.get("fields", {"ambiguous_matches": duplicate_obj.get("matches", [])})),
    )


class DeckCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)


class ConfirmInput(BaseModel):
    entry_ids: list[str] = Field(min_length=1, max_length=500)


class EntryEdit(BaseModel):
    # For qa batches german/other are the question/answer. The per-type limit
    # (300 for vocabulary) is checked against the batch in edit_preview_entry.
    german: str = Field(min_length=1, max_length=max(MAX_CELL_CHARS.values()))
    other: str = Field(min_length=1, max_length=max(MAX_CELL_CHARS.values()))


def find_managed_notes(deck_name: str, stable_ids: list[str]) -> dict[str, int]:
    """Returns {stable_id: note_id} for notes this bridge already added, in one query."""
    if not stable_ids:
        return {}
    id_terms = " OR ".join(f'WortkartenID:"{stable_id}"' for stable_id in stable_ids)
    note_ids = anki_request("findNotes", {"query": f'deck:"{anki_quote(deck_name)}" ({id_terms})'})
    if not isinstance(note_ids, list):
        raise HTTPException(status_code=502, detail="AnkiConnect returned an invalid note search result.")
    if not note_ids:
        return {}
    infos = anki_request("notesInfo", {"notes": note_ids}, timeout=30.0)
    if not isinstance(infos, list):
        raise HTTPException(status_code=502, detail="AnkiConnect returned invalid note details.")
    wanted = set(stable_ids)
    found: dict[str, int] = {}
    for note in infos:
        field = note.get("fields", {}).get("WortkartenID", {})
        value = field.get("value", "") if isinstance(field, dict) else str(field)
        if value in wanted:
            if value in found:
                raise HTTPException(status_code=409, detail="Multiple Anki notes have this bridge ID. Resolve the duplicate in Anki before retrying.")
            found[value] = int(note["noteId"])
    return found


@app.get("/api/status")
def status() -> dict:
    anki_status = "unavailable"
    anki_error = None
    anki_version = None
    decks = []
    try:
        anki_version = anki_request("version")
        decks = anki_request("deckNamesAndIds") or []
        anki_status = "connected"
    except HTTPException as exc:
        anki_error = exc.detail
    return {
        "status": "ok",
        "anki": anki_status,
        "anki_error": anki_error,
        "anki_version": anki_version,
        **settings_payload(),
        "bridge_hosts": private_addresses(),
        "bridge_port": config.PORT,
    }


def settings_payload() -> dict:
    """Public view of the settings. Never includes the token."""
    settings = config.load_settings()
    return {
        "configured": config.is_configured(),
        "service_host": urlparse(settings.extraction_url).hostname or "",
        "install_name": settings.install_name,
        "lan_access": settings.lan_access,
        "token_storage": settings.token_storage,
    }


class SettingsUpdate(BaseModel):
    access_code: str | None = Field(default=None, max_length=2000)
    lan_access: bool | None = None


@app.get("/api/settings")
def get_settings() -> dict:
    return settings_payload()


@app.put("/api/settings")
def update_settings(payload: SettingsUpdate, request: Request) -> dict:
    # Only the PC itself may change the access code or open the bridge to the LAN.
    if not is_loopback(request.client.host if request.client else ""):
        raise HTTPException(status_code=403, detail="Settings can only be changed on the PC that runs the bridge.")
    if payload.access_code is not None:
        try:
            base_url, token = config.decode_access_code(payload.access_code)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        install = check_access(base_url, token)
        config.save_access(base_url, token, install)
    if payload.lan_access is not None:
        config.set_lan_access(payload.lan_access)
    return settings_payload()


@app.get("/api/decks")
def list_decks() -> list[dict]:
    result = anki_request("deckNamesAndIds")
    if not isinstance(result, dict):
        raise HTTPException(status_code=502, detail="AnkiConnect returned an invalid deck list.")
    return [{"id": int(deck_id), "name": name} for name, deck_id in result.items()]


@app.post("/api/decks")
def create_deck(payload: DeckCreate) -> dict:
    name = re.sub(r"\s+", " ", payload.name).strip()
    if not name:
        raise HTTPException(status_code=422, detail="Deck name cannot be blank.")
    deck_id = anki_request("createDeck", {"deck": name})
    # Anki deck names are case-insensitive: "spanish" returns the existing
    # "Spanish" deck. Report the name Anki actually uses, or scans would 404.
    decks = anki_request("deckNamesAndIds")
    if isinstance(decks, dict):
        name = next((existing for existing, existing_id in decks.items() if existing_id == deck_id), name)
    return {"id": deck_id, "name": name}


@app.post("/api/scans")
def create_scan(
    deck_name: str = Form(...),
    consent: bool = Form(...),
    image: UploadFile = File(...),
    card_type: CardType = Form("vocabulary"),
    language_pair: Literal["en-de", "fr-de"] | None = Form(None),
) -> dict:
    if card_type == "vocabulary" and language_pair is None:
        raise HTTPException(status_code=422, detail="Choose the vocabulary languages.")
    if card_type == "qa":
        language_pair = None
    if not consent:
        raise HTTPException(status_code=400, detail="Consent is required before sending a page image to the hosted extraction service.")
    if image.content_type not in {"image/jpeg", "image/png", "image/webp"}:
        raise HTTPException(status_code=415, detail="Choose a JPG, PNG, or WebP photo.")
    image_bytes = image.file.read(MAX_IMAGE_BYTES + 1)
    if not image_bytes or len(image_bytes) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="The image must be between 1 byte and 12 MB.")
    deck_result = anki_request("deckNamesAndIds")
    if not isinstance(deck_result, dict) or deck_name not in deck_result:
        raise HTTPException(status_code=404, detail="That deck is not available in Anki. Refresh the deck list.")
    pair = language_pair or ""
    tsv = extract_tsv(image_bytes, image.filename or "workbook-page.jpg", image.content_type, pair, card_type)
    pairs = parse_tsv(tsv, pair, card_type)
    if not pairs:
        found = "question cards" if card_type == "qa" else "vocabulary pairs"
        raise HTTPException(status_code=422, detail=f"No {found} were found. Try a clearer photo or another page.")
    duplicates = find_duplicates(deck_name, pair, pairs, card_type)
    batch_id = str(uuid.uuid4())
    created_at = now()
    with connection() as db:
        db.execute(
            "INSERT INTO bridge_batches (id, deck_name, language_pair, card_type, status, consent_at, created_at) VALUES (?, ?, ?, ?, 'preview', ?, ?)",
            (batch_id, deck_name, pair, card_type, created_at, created_at),
        )
        for (german, other), duplicate in zip(pairs, duplicates):
            db.execute(
                """INSERT INTO bridge_entries
                   (id, batch_id, german, other, language_pair, duplicate, duplicate_note_id, duplicate_note_fields, state, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)""",
                (str(uuid.uuid4()), batch_id, german, other, pair, *duplicate_columns(duplicate), created_at),
            )
        entries = [entry_payload(row) for row in db.execute("SELECT * FROM bridge_entries WHERE batch_id = ? ORDER BY rowid", (batch_id,))]
    # Image bytes become unreachable after return; never store or log them.
    return {"id": batch_id, "deck_name": deck_name, "card_type": card_type, "language_pair": pair, "entries": entries}


# One confirm at a time: a double tap (or phone + PC) must not run two addNotes
# for the same rows. The second call reconciles via stable IDs instead.
_confirm_lock = threading.Lock()


def record_added(db: sqlite3.Connection, entry_id: str, note_id: int, deck_name: str) -> None:
    db.execute("UPDATE bridge_entries SET state = 'added', anki_note_id = ? WHERE id = ?", (note_id, entry_id))
    db.execute(
        "INSERT OR REPLACE INTO anki_note_mappings (entry_id, note_id, deck_name, stable_id, created_at) VALUES (?, ?, ?, ?, ?)",
        (entry_id, note_id, deck_name, entry_id, now()),
    )


@app.post("/api/batches/{batch_id}/confirm")
def confirm_batch(batch_id: str, payload: ConfirmInput) -> dict:
    with _confirm_lock:
        result = _confirm_batch(batch_id, payload)
    # Push new notes to AnkiWeb so the phone only needs its own sync. Best effort:
    # the notes are already in Anki, so a failed sync (not signed in to AnkiWeb,
    # offline, a full sync needing confirmation in Anki) never fails the confirm.
    if any(row["status"] == "added" for row in result["results"]):
        result["sync"] = sync_to_ankiweb()
    return result


def sync_to_ankiweb() -> dict:
    try:
        anki_request("sync", timeout=60.0)
    except HTTPException as exc:
        return {"ok": False, "error": exc.detail}
    return {"ok": True, "error": None}


def _confirm_batch(batch_id: str, payload: ConfirmInput) -> dict:
    with connection() as db:
        batch = db.execute("SELECT * FROM bridge_batches WHERE id = ?", (batch_id,)).fetchone()
        if not batch:
            raise HTTPException(status_code=404, detail="Preview batch not found.")
        deck_name = batch["deck_name"]
        selected_ids = list(dict.fromkeys(payload.entry_ids))
        placeholders = ",".join("?" for _ in selected_ids)
        selected = db.execute(
            f"SELECT * FROM bridge_entries WHERE batch_id = ? AND id IN ({placeholders}) ORDER BY rowid",
            [batch_id, *selected_ids],
        ).fetchall()
        if len(selected) != len(selected_ids):
            raise HTTPException(status_code=400, detail="One or more selected cards do not belong to this preview.")
        deck_result = anki_request("deckNamesAndIds")
        if not isinstance(deck_result, dict) or deck_name not in deck_result:
            raise HTTPException(status_code=404, detail="The selected deck is no longer available in Anki.")
        card_type = batch["card_type"]
        ensure_note_model(card_type)
        results: dict[str, dict] = {}
        # First reconcile stable IDs. This handles a lost addNotes response safely
        # and avoids treating our own earlier successful add as a foreign duplicate.
        managed = find_managed_notes(deck_name, [row["id"] for row in selected])
        to_add = []
        for row in selected:
            if row["id"] in managed:
                record_added(db, row["id"], managed[row["id"]], deck_name)
                results[row["id"]] = {"id": row["id"], "status": "added", "note_id": managed[row["id"]]}
            elif row["duplicate"]:
                results[row["id"]] = {"id": row["id"], "status": "duplicate", "note_id": None}
            else:
                to_add.append(row)
        # Close the preview/confirm race: pairs that appeared in Anki since the
        # preview are flagged and skipped individually; the rest are still added.
        if to_add:
            duplicates = find_duplicates(deck_name, batch["language_pair"], [(row["german"], row["other"]) for row in to_add], card_type)
            still_new = []
            for row, duplicate in zip(to_add, duplicates):
                if duplicate:
                    db.execute(
                        "UPDATE bridge_entries SET duplicate = ?, duplicate_note_id = ?, duplicate_note_fields = ? WHERE id = ?",
                        (*duplicate_columns(duplicate), row["id"]),
                    )
                    results[row["id"]] = {"id": row["id"], "status": "duplicate", "note_id": None}
                else:
                    still_new.append(row)
            to_add = still_new
        note_inputs = []
        for row in to_add:
            if card_type == "qa":
                fields = {"Front": html.escape(row["german"]), "Back": html.escape(row["other"]), "WortkartenID": row["id"]}
                tags = ["wortkarten", "qa"]
            else:
                other_field = LANGUAGE_COLUMNS[batch["language_pair"]]
                fields = {"German": html.escape(row["german"]), "English": "", "French": "", "LanguagePair": other_field, "WortkartenID": row["id"]}
                fields[other_field] = html.escape(row["other"])
                tags = ["wortkarten", batch["language_pair"]]
            note_inputs.append(
                {
                    "deckName": deck_name,
                    "modelName": NOTE_MODELS[card_type]["modelName"],
                    "fields": fields,
                    "tags": tags,
                    # Anki's own check compares only the first field (German), which
                    # would block homonyms and the same word in en-de and fr-de. The
                    # bridge's pair-level check above is the duplicate guard.
                    "options": {"allowDuplicate": True},
                }
            )
        # Persist intent before addNotes. If the response is lost, stable IDs are
        # queried from Anki before any retry so a note is not created twice.
        db.execute("UPDATE bridge_batches SET status = 'adding' WHERE id = ?", (batch_id,))
        for row in to_add:
            db.execute("UPDATE bridge_entries SET state = 'adding' WHERE id = ?", (row["id"],))
        db.commit()

    added = []
    if note_inputs:
        try:
            added = anki_request("addNotes", {"notes": note_inputs}, timeout=30.0)
            if not isinstance(added, list) or len(added) != len(to_add):
                raise HTTPException(status_code=502, detail="AnkiConnect returned an unexpected result for adding cards.")
        except HTTPException:
            # Mark as uncertain. A retry reconciles stable IDs before another add.
            with connection() as db:
                db.execute("UPDATE bridge_batches SET status = 'uncertain' WHERE id = ?", (batch_id,))
            raise

    with connection() as db:
        for row, note_id in zip(to_add, added):
            if note_id is None:
                db.execute("UPDATE bridge_entries SET state = 'failed' WHERE id = ?", (row["id"],))
                results[row["id"]] = {"id": row["id"], "status": "duplicate_or_failed", "note_id": None}
            else:
                record_added(db, row["id"], int(note_id), deck_name)
                results[row["id"]] = {"id": row["id"], "status": "added", "note_id": int(note_id)}
        db.execute("UPDATE bridge_batches SET status = 'completed' WHERE id = ?", (batch_id,))
    return {"batch_id": batch_id, "results": [results[row["id"]] for row in selected]}


@app.put("/api/batches/{batch_id}/entries/{entry_id}")
def edit_preview_entry(batch_id: str, entry_id: str, payload: EntryEdit) -> dict:
    german, other = payload.german.strip(), payload.other.strip()
    if not german or not other:
        raise HTTPException(status_code=422, detail="Both sides of the card are required.")
    with connection() as db:
        batch = db.execute("SELECT * FROM bridge_batches WHERE id = ?", (batch_id,)).fetchone()
        row = db.execute(
            "SELECT * FROM bridge_entries WHERE id = ? AND batch_id = ? AND state = 'pending'", (entry_id, batch_id)
        ).fetchone()
    if not batch or not row:
        raise HTTPException(status_code=404, detail="Editable preview card not found.")
    max_cell = MAX_CELL_CHARS[batch["card_type"]]
    if len(german) > max_cell or len(other) > max_cell:
        raise HTTPException(status_code=422, detail=f"Each side of the card can be at most {max_cell} characters.")
    try:
        columns = duplicate_columns(find_duplicates(batch["deck_name"], batch["language_pair"], [(german, other)], batch["card_type"])[0])
    except HTTPException:
        # Anki unreachable: keep the old flag. Confirm re-checks duplicates anyway.
        columns = (row["duplicate"], row["duplicate_note_id"], row["duplicate_note_fields"])
    with connection() as db:
        result = db.execute(
            """UPDATE bridge_entries SET german = ?, other = ?, duplicate = ?, duplicate_note_id = ?, duplicate_note_fields = ?
               WHERE id = ? AND batch_id = ? AND state = 'pending'""",
            (german, other, *columns, entry_id, batch_id),
        )
        if not result.rowcount:
            raise HTTPException(status_code=404, detail="Editable preview card not found.")
        row = db.execute("SELECT * FROM bridge_entries WHERE id = ?", (entry_id,)).fetchone()
    return entry_payload(row)


@app.post("/api/batches/{batch_id}/recheck")
def recheck_batch(batch_id: str) -> dict:
    """Re-reads the batch's deck in Anki: whether it still exists, and the duplicate
    flags of pending rows in both directions (confirm only ever sets them), so
    notes added or deleted in Anki during review are reflected."""
    with _confirm_lock:
        with connection() as db:
            batch = db.execute("SELECT * FROM bridge_batches WHERE id = ?", (batch_id,)).fetchone()
            if not batch:
                raise HTTPException(status_code=404, detail="Preview batch not found.")
            rows = db.execute("SELECT * FROM bridge_entries WHERE batch_id = ? AND state = 'pending' ORDER BY rowid", (batch_id,)).fetchall()
        decks = anki_request("deckNamesAndIds")
        if not isinstance(decks, dict):
            raise HTTPException(status_code=502, detail="AnkiConnect returned an invalid deck list.")
        deck_available = batch["deck_name"] in decks
        if deck_available and rows:
            duplicates = find_duplicates(batch["deck_name"], batch["language_pair"], [(row["german"], row["other"]) for row in rows], batch["card_type"])
            with connection() as db:
                for row, duplicate in zip(rows, duplicates):
                    # Matching the text skips a row edited since it was read here.
                    db.execute(
                        """UPDATE bridge_entries SET duplicate = ?, duplicate_note_id = ?, duplicate_note_fields = ?
                           WHERE id = ? AND state = 'pending' AND german = ? AND other = ?""",
                        (*duplicate_columns(duplicate), row["id"], row["german"], row["other"]),
                    )
    return {**get_batch(batch_id), "deck_available": deck_available}


@app.get("/api/batches/{batch_id}")
def get_batch(batch_id: str) -> dict:
    with connection() as db:
        batch = db.execute("SELECT * FROM bridge_batches WHERE id = ?", (batch_id,)).fetchone()
        if not batch:
            raise HTTPException(status_code=404, detail="Preview batch not found.")
        rows = db.execute("SELECT * FROM bridge_entries WHERE batch_id = ? ORDER BY rowid", (batch_id,)).fetchall()
    return {"id": batch_id, "status": batch["status"], "deck_name": batch["deck_name"], "card_type": batch["card_type"], "language_pair": batch["language_pair"], "entries": [entry_payload(row) for row in rows]}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=config.PORT, access_log=False)
