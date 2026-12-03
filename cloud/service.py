from __future__ import annotations

import base64
import hmac
import logging
import os
import re
import threading
import time
from collections import defaultdict, deque
from pathlib import Path

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("wortkarten.extraction")

# Per-install bearer tokens, one "<install-name> <token>" per line. Mounted from
# Secret Manager on Cloud Run and re-read every TOKEN_CACHE_SECONDS, so installs
# can be added or revoked without a redeploy. EXTRACTION_API_KEY (a single token,
# install "default") is the fallback for local development.
TOKENS_FILE = os.getenv("TOKENS_FILE", "/secrets/tokens")
TOKEN_CACHE_SECONDS = 60.0
API_KEY = os.getenv("EXTRACTION_API_KEY", "")
ALLOW_UNAUTHENTICATED = os.getenv("ALLOW_UNAUTHENTICATED", "false").lower() == "true"
RATE_LIMIT_PER_MINUTE = int(os.getenv("RATE_LIMIT_PER_MINUTE", "30"))
if ALLOW_UNAUTHENTICATED:
    logger.warning("ALLOW_UNAUTHENTICATED=true: /extract answers without any bearer token. Use only for local testing.")
MODEL = os.getenv("EXTRACTION_MODEL", "gemini-3.5-flash-lite")
VERTEX_PROJECT = os.getenv("GOOGLE_CLOUD_PROJECT") or os.getenv("VERTEX_PROJECT") or ""
VERTEX_LOCATION = os.getenv("VERTEX_LOCATION", "global")
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "")
MODEL_PROVIDER = os.getenv("MODEL_PROVIDER", "vertex" if VERTEX_PROJECT else "gemini" if GEMINI_API_KEY else "").lower()
MODEL_BASE_URL = os.getenv("MODEL_BASE_URL", "").rstrip("/")
MODEL_API_KEY = os.getenv("MODEL_API_KEY", "")
PROVIDER_TIMEOUT_MS = int(os.getenv("PROVIDER_TIMEOUT_SECONDS", "90")) * 1000
MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_TSV_BYTES = 1024 * 1024
# Multipart overhead on top of the image; larger declared bodies are refused unread.
MAX_BODY_BYTES = MAX_IMAGE_BYTES + 1024 * 1024
EXTRACT_PATHS = {"/", "/extract"}
UNAUTHENTICATED = "unauthenticated"
ALLOWED_IMAGE_TYPES = {"image/jpeg", "image/png", "image/webp"}
LANGUAGE_COLUMNS = {"en-de": "English", "fr-de": "French"}
# vocabulary: German <-> English/French word pairs from a vocabulary list.
# qa: question -> answer study cards from an ordinary textbook page.
CARD_TYPES = ("vocabulary", "qa")
MAX_CELL_CHARS = {"vocabulary": 300, "qa": 500}


def card_columns(card_type: str, language_pair: str) -> tuple[str, str]:
    """The TSV header for a request; language_pair matters only for vocabulary."""
    if card_type == "qa":
        return ("Front", "Back")
    return ("German", LANGUAGE_COLUMNS[language_pair])

app = FastAPI(title="Wortkarten extraction service", version="0.1.0")


# The health path is /health, not /healthz: Cloud Run's Google Front End
# intercepts /healthz for its own health-check machinery and answers 404
# itself, so requests to /healthz never reach the container.
@app.get("/health", include_in_schema=False)
def health() -> dict:
    return {"status": "ok"}


def parse_tokens(text: str) -> dict[str, str]:
    """Maps token -> install name. A lone bare token (the old shared key) is install 'default'."""
    lines = [line.strip() for line in text.splitlines() if line.strip() and not line.strip().startswith("#")]
    if len(lines) == 1 and len(lines[0].split()) == 1:
        return {lines[0]: "default"}
    tokens: dict[str, str] = {}
    for number, line in enumerate(lines, start=1):
        parts = line.split()
        if len(parts) == 2:
            tokens[parts[1]] = parts[0]
        else:
            logger.warning("ignoring malformed token line %d (expected '<install-name> <token>')", number)
    return tokens


_token_cache: tuple[float, dict[str, str]] | None = None
_token_lock = threading.Lock()


def load_tokens() -> dict[str, str]:
    global _token_cache
    with _token_lock:
        now = time.monotonic()
        if _token_cache is not None and now - _token_cache[0] < TOKEN_CACHE_SECONDS:
            return _token_cache[1]
        try:
            text = Path(TOKENS_FILE).read_text(encoding="utf-8")
        except OSError:
            # No mounted file: local development with a single EXTRACTION_API_KEY.
            return {API_KEY: "default"} if API_KEY else {}
        _token_cache = (now, parse_tokens(text))
        return _token_cache[1]


def require_api_key(request: Request) -> str:
    """Returns the install name the bearer token belongs to."""
    tokens = load_tokens()
    if not tokens:
        if ALLOW_UNAUTHENTICATED:
            return UNAUTHENTICATED
        raise HTTPException(status_code=503, detail="The service has no API key configured.")
    scheme, _, presented = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() == "bearer" and presented:
        match = None
        # Compare against every token (no early exit) so timing reveals nothing.
        for token, install in tokens.items():
            if hmac.compare_digest(presented.encode("utf-8"), token.encode("utf-8")):
                match = install
        if match is not None:
            return match
    raise HTTPException(status_code=401, detail="Invalid or missing bearer token.")


_request_times: defaultdict[str, deque] = defaultdict(deque)
_rate_lock = threading.Lock()


def check_rate_limit(request: Request, install: str) -> None:
    """Limits each install; without auth (local testing only) it limits each client IP."""
    key = f"install:{install}"
    if install == UNAUTHENTICATED:
        # Cloud Run appends the real client address as the LAST entry; earlier
        # entries are whatever the client sent and must not be trusted.
        forwarded = request.headers.get("x-forwarded-for", "")
        key = "ip:" + (forwarded.split(",")[-1].strip() or (request.client.host if request.client else "unknown"))
    now = time.monotonic()
    with _rate_lock:
        times = _request_times[key]
        while times and now - times[0] >= 60.0:
            times.popleft()
        if len(times) >= RATE_LIMIT_PER_MINUTE:
            raise HTTPException(status_code=429, detail="Rate limit exceeded; retry in a minute.")
        times.append(now)


@app.middleware("http")
async def guard_extract(request: Request, call_next):
    # Runs before FastAPI parses the multipart body, so unauthenticated,
    # oversized, or rate-limited uploads are rejected without being read.
    extracting = request.method == "POST" and request.url.path in EXTRACT_PATHS
    if extracting or (request.method == "GET" and request.url.path == "/whoami"):
        try:
            request.state.install = require_api_key(request)
            if extracting:
                content_length = request.headers.get("content-length", "")
                if content_length and (not content_length.isdigit() or int(content_length) > MAX_BODY_BYTES):
                    raise HTTPException(status_code=413, detail="The image must be between 1 byte and 12 MB.")
                check_rate_limit(request, request.state.install)
        except HTTPException as exc:
            return JSONResponse({"detail": exc.detail}, status_code=exc.status_code)
    return await call_next(request)


@app.get("/whoami")
def whoami(request: Request) -> dict:
    """Lets a bridge confirm its access code during setup. Auth runs in guard_extract."""
    return {"install": request.state.install}


def build_prompt(card_type: str, language_pair: str) -> str:
    if card_type == "qa":
        return (
            "You are creating study flashcards from a photographed textbook page.\n"
            "Respond with ONLY a tab-separated table, no prose and no markdown fences.\n"
            "The first row must be exactly the header: Front\\tBack\n"
            "Every following row must be exactly two cells: <question>\\t<answer>\n"
            "Make one card for each important fact, definition, concept, date, name, or cause and effect "
            "that the page actually states. Ask a clear, specific question that can be understood without "
            "seeing the page, and give a concise answer (a few words or one short sentence). "
            "Use only information from the page, never outside knowledge. "
            "Write the cards in the same language as the page. "
            "Skip page headers, page numbers, captions without content, and exercise instructions. "
            "Make at most 25 cards. Never put a tab or a line break inside a cell. "
            "Each cell must be non-empty and at most 500 characters."
        )
    column = LANGUAGE_COLUMNS[language_pair]
    return (
        "You are extracting vocabulary from a photographed workbook page.\n"
        "Respond with ONLY a tab-separated table, no prose and no markdown fences.\n"
        f"The first row must be exactly the header: German\\t{column}\n"
        "Every following row must be exactly two cells: <german term>\\t<"
        f"{column.lower()} translation>\n"
        "Transcribe exactly what is written on the page. Skip page headers, page numbers, "
        "example sentences, and anything that is not a vocabulary entry. "
        "Each cell must be non-empty and at most 300 characters."
    )


def resolve_provider() -> str:
    """Returns the configured provider or raises a 503 with a specific message."""
    if MODEL_PROVIDER in ("vertex", "gemini", "openai"):
        provider = MODEL_PROVIDER
    elif not MODEL_PROVIDER and (VERTEX_PROJECT or GEMINI_API_KEY):
        provider = "vertex" if VERTEX_PROJECT else "gemini"
    else:
        raise HTTPException(
            status_code=503,
            detail=f"MODEL_PROVIDER must be 'vertex', 'gemini', or 'openai' (got '{MODEL_PROVIDER or 'unset'}').",
        )
    if provider == "vertex" and not VERTEX_PROJECT:
        raise HTTPException(status_code=503, detail="MODEL_PROVIDER=vertex requires GOOGLE_CLOUD_PROJECT or VERTEX_PROJECT.")
    if provider == "gemini" and not GEMINI_API_KEY:
        raise HTTPException(status_code=503, detail="MODEL_PROVIDER=gemini requires GEMINI_API_KEY.")
    if provider == "openai" and (not MODEL_BASE_URL or not MODEL_API_KEY):
        raise HTTPException(status_code=503, detail="MODEL_PROVIDER=openai requires MODEL_BASE_URL and MODEL_API_KEY.")
    if not MODEL:
        raise HTTPException(status_code=503, detail="EXTRACTION_MODEL must be set to the model id to call.")
    return provider


def call_provider(image: bytes, content_type: str, prompt: str) -> str:
    provider = resolve_provider()
    if provider == "openai":
        return call_openai_compatible(image, content_type, prompt)
    client = get_provider_client(provider)
    from google.genai import types

    try:
        response = client.models.generate_content(
            model=MODEL,
            contents=[types.Part.from_bytes(data=image, mime_type=content_type), prompt],
            config=types.GenerateContentConfig(temperature=0.0, response_mime_type="text/plain"),
        )
    except Exception as exc:
        logger.warning("provider call failed: %r", exc)
        raise HTTPException(status_code=502, detail="The model provider failed to process this page.") from exc
    text = getattr(response, "text", None)
    if not isinstance(text, str) or not text.strip():
        raise HTTPException(status_code=502, detail="The model provider returned an empty response.")
    return text


def call_openai_compatible(image: bytes, content_type: str, prompt: str) -> str:
    """Calls any OpenAI-compatible /chat/completions endpoint (DashScope/Qwen,
    OpenRouter, vLLM, OpenAI, ...) with the image inlined as a data URI."""
    data_uri = f"data:{content_type};base64,{base64.b64encode(image).decode('ascii')}"
    payload = {
        "model": MODEL,
        "temperature": 0.0,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": data_uri}},
                ],
            }
        ],
    }
    try:
        response = httpx.post(
            MODEL_BASE_URL + "/chat/completions",
            json=payload,
            headers={"Authorization": f"Bearer {MODEL_API_KEY}"},
            timeout=PROVIDER_TIMEOUT_MS / 1000,
        )
    except httpx.HTTPError as exc:
        logger.warning("provider call failed: %r", exc)
        raise HTTPException(status_code=502, detail="The model provider failed to process this page.") from exc
    if response.status_code != 200:
        logger.warning("provider returned %d: %s", response.status_code, response.text[:500])
        raise HTTPException(status_code=502, detail="The model provider failed to process this page.")
    try:
        text = response.json()["choices"][0]["message"]["content"]
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        logger.warning("provider response malformed: %r", exc)
        raise HTTPException(status_code=502, detail="The model provider returned an unexpected response shape.") from exc
    if not isinstance(text, str) or not text.strip():
        raise HTTPException(status_code=502, detail="The model provider returned an empty response.")
    return text


_provider_client = None


def get_provider_client(provider: str):
    global _provider_client
    if _provider_client is not None:
        return _provider_client
    from google.genai import Client, types

    http_options = types.HttpOptions(timeout=PROVIDER_TIMEOUT_MS)
    if provider == "vertex":
        _provider_client = Client(vertexai=True, project=VERTEX_PROJECT, location=VERTEX_LOCATION, http_options=http_options)
    else:
        _provider_client = Client(api_key=GEMINI_API_KEY, http_options=http_options)
    return _provider_client


def sanitize_tsv(text: str, columns: tuple[str, str], max_cell: int = 300) -> tuple[str, int]:
    cleaned = text.strip()
    fenced = re.fullmatch(r"```[a-zA-Z0-9_-]*\s*\n(.*)\n?```", cleaned, flags=re.DOTALL)
    if fenced:
        cleaned = fenced.group(1).strip()
    lines = [line for line in cleaned.replace("\r\n", "\n").replace("\r", "\n").split("\n") if line.strip()]
    if lines:
        header = [cell.strip().lstrip("\ufeff").casefold() for cell in lines[0].split("\t")]
        if header == [column.casefold() for column in columns]:
            lines = lines[1:]
    rows = []
    dropped = 0
    for line in lines:
        cells = [cell.strip() for cell in line.split("\t")]
        if len(cells) == 2 and cells[0] and cells[1] and len(cells[0]) <= max_cell and len(cells[1]) <= max_cell:
            rows.append(cells[0] + "\t" + cells[1])
        else:
            dropped += 1
    if not rows:
        raise HTTPException(status_code=502, detail="The model returned no usable card rows.")
    tsv = "\t".join(columns) + "\n" + "\n".join(rows) + "\n"
    if len(tsv.encode("utf-8")) > MAX_TSV_BYTES:
        raise HTTPException(status_code=502, detail="The model response exceeded the TSV size limit.")
    return tsv, dropped


@app.post("/", include_in_schema=False)
@app.post("/extract")
def extract(
    request: Request,
    image: UploadFile = File(...),
    format: str = Form(...),
    card_type: str = Form("vocabulary"),
    language_pair: str = Form(""),
) -> dict:
    # Auth, body size, and rate limit are enforced by guard_extract. This is a
    # plain def so the blocking provider call runs in the thread pool.
    # card_type defaults to vocabulary so bridges that predate it keep working.
    if format != "tsv":
        raise HTTPException(status_code=422, detail="Only format=tsv is supported.")
    if card_type not in CARD_TYPES:
        raise HTTPException(status_code=422, detail="card_type must be 'vocabulary' or 'qa'.")
    if card_type == "vocabulary" and language_pair not in LANGUAGE_COLUMNS:
        raise HTTPException(status_code=422, detail="language_pair must be 'en-de' or 'fr-de'.")
    if image.content_type not in ALLOWED_IMAGE_TYPES:
        raise HTTPException(status_code=415, detail="image must be image/jpeg, image/png, or image/webp.")
    image_bytes = image.file.read(MAX_IMAGE_BYTES + 1)
    if not image_bytes or len(image_bytes) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="The image must be between 1 byte and 12 MB.")
    started = time.monotonic()
    try:
        raw = call_provider(image_bytes, image.content_type, build_prompt(card_type, language_pair))
        tsv, dropped = sanitize_tsv(raw, card_columns(card_type, language_pair), MAX_CELL_CHARS[card_type])
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail="The model provider failed to process this page.") from exc
    logger.info(
        "extract ok install=%s card_type=%s language_pair=%s image_bytes=%d rows=%d dropped=%d seconds=%.1f",
        request.state.install, card_type, language_pair or "-", len(image_bytes), tsv.count(chr(10)) - 1, dropped, time.monotonic() - started,
    )
    return {"tsv": tsv, "rows_dropped": dropped}
