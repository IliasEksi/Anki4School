"""Bridge settings.

Non-secret values live in ``settings.json`` in the user's config folder; the
extraction access token lives in the OS credential store (Windows Credential
Manager, Secret Service on Linux), with a 0600 file as fallback. Both are
written by the setup page; there is nothing for users to edit by hand.

``WORTKARTEN_HOME`` points config and data at one folder and keeps the token in
a file there. Development and tests use it so they never touch the real
credential store.
"""

from __future__ import annotations

import base64
import binascii
import json
import os
import sys
import threading
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from urllib.parse import urlparse

import keyring
from keyring.errors import KeyringError
from platformdirs import user_config_dir, user_data_dir

APP_NAME = "Wortkarten"
KEYRING_SERVICE = "wortkarten"
KEYRING_USER = "extraction-token"
ACCESS_CODE_PREFIX = "wk1-"
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}

# Fixed for users; environment overrides exist only for development.
ANKI_URL = os.getenv("ANKI_CONNECT_URL", "http://127.0.0.1:8765")
PORT = int(os.getenv("PORT", "8000"))

_lock = threading.Lock()
_cached: Settings | None = None


@dataclass(frozen=True)
class Settings:
    extraction_url: str = ""
    install_name: str = ""
    # Packaged builds default to phone access (the point of the app); source
    # runs default to this PC only, like the old 127.0.0.1 bind.
    lan_access: bool = bool(getattr(sys, "frozen", False))
    token_storage: str = ""


def _home() -> Path | None:
    home = os.getenv("WORTKARTEN_HOME")
    return Path(home) if home else None


def config_dir() -> Path:
    home = _home()
    return home / "config" if home else Path(user_config_dir(APP_NAME, appauthor=False))


def data_dir() -> Path:
    home = _home()
    return home / "data" if home else Path(user_data_dir(APP_NAME, appauthor=False))


def _settings_path() -> Path:
    return config_dir() / "settings.json"


def _token_path() -> Path:
    return config_dir() / "token"


def _use_keyring() -> bool:
    return _home() is None


def reset_cache() -> None:
    global _cached
    with _lock:
        _cached = None


def load_settings() -> Settings:
    global _cached
    with _lock:
        if _cached is None:
            _cached = _read_settings()
        return _cached


def _read_settings() -> Settings:
    try:
        raw = json.loads(_settings_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return Settings()
    if not isinstance(raw, dict):
        return Settings()
    defaults = Settings()
    return Settings(
        extraction_url=str(raw.get("extraction_url", "")),
        install_name=str(raw.get("install_name", "")),
        lan_access=bool(raw.get("lan_access", defaults.lan_access)),
        token_storage=str(raw.get("token_storage", "")),
    )


def _update(**changes) -> Settings:
    """Caller holds _lock."""
    global _cached
    settings = replace(_cached if _cached is not None else _read_settings(), **changes)
    path = _settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(asdict(settings), indent=2), encoding="utf-8")
    os.replace(temporary, path)
    _cached = settings
    return settings


def get_token() -> str:
    if _use_keyring():
        try:
            token = keyring.get_password(KEYRING_SERVICE, KEYRING_USER)
            if token:
                return token
        except KeyringError:
            pass
    try:
        return _token_path().read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _store_token(token: str) -> str:
    """Stores the token and returns where it went: 'keyring' or 'file'."""
    if _use_keyring():
        try:
            keyring.set_password(KEYRING_SERVICE, KEYRING_USER, token)
            _token_path().unlink(missing_ok=True)
            return "keyring"
        except KeyringError:
            pass
    path = _token_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        handle.write(token)
    return "file"


def is_configured() -> bool:
    return bool(load_settings().extraction_url and get_token())


def save_access(url: str, token: str, install_name: str) -> Settings:
    with _lock:
        storage = _store_token(token)
        return _update(extraction_url=url, install_name=install_name, token_storage=storage)


def set_lan_access(enabled: bool) -> Settings:
    with _lock:
        return _update(lan_access=enabled)


def encode_access_code(url: str, token: str) -> str:
    payload = base64.urlsafe_b64encode(f"{url} {token}".encode("utf-8")).decode("ascii").rstrip("=")
    return ACCESS_CODE_PREFIX + payload


def decode_access_code(code: str) -> tuple[str, str]:
    """Returns (service base URL, token). Raises ValueError with a user-facing message."""
    code = "".join(code.split())  # tolerate line breaks from copy and paste
    if not code.startswith(ACCESS_CODE_PREFIX):
        raise ValueError("This is not a Wortkarten access code. It starts with wk1-.")
    body = code[len(ACCESS_CODE_PREFIX):]
    try:
        text = base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError, ValueError) as exc:
        raise ValueError("The access code is damaged. Copy it again.") from exc
    url, _, token = text.partition(" ")
    parsed = urlparse(url)
    if not token or " " in token or parsed.scheme not in {"https", "http"} or not parsed.hostname:
        raise ValueError("The access code is damaged. Copy it again.")
    if parsed.scheme != "https" and parsed.hostname not in LOCAL_HOSTS:
        raise ValueError("The access code must point to an HTTPS service.")
    url = url.rstrip("/")
    if url.endswith("/extract"):
        url = url[: -len("/extract")]
    return url, token
