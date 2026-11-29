from __future__ import annotations

import hmac
import logging
import os
import re
import threading
import time
from collections import defaultdict, deque

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile

logger = logging.getLogger("wortkarten.extraction")

API_KEY = os.getenv("EXTRACTION_API_KEY", "")
ALLOW_UNAUTHENTICATED = os.getenv("ALLOW_UNAUTHENTICATED", "false").lower() == "true"
RATE_LIMIT_PER_MINUTE = int(os.getenv("RATE_LIMIT_PER_MINUTE", "30"))
if ALLOW_UNAUTHENTICATED:
    logger.warning("ALLOW_UNAUTHENTICATED=true: /extract answers without any bearer token. Use only for local testing.")
MODEL = os.getenv("EXTRACTION_MODEL", "gemini-2.5-flash")
VERTEX_PROJECT = os.getenv("GOOGLE_CLOUD_PROJECT") or os.getenv("VERTEX_PROJECT") or ""
VERTEX_LOCATION = os.getenv("VERTEX_LOCATION", "us-central1")
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "")
PROVIDER_TIMEOUT_MS = int(os.getenv("PROVIDER_TIMEOUT_SECONDS", "90")) * 1000
MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_TSV_BYTES = 1024 * 1024
ALLOWED_IMAGE_TYPES = {"image/jpeg", "image/png", "image/webp"}
LANGUAGE_COLUMNS = {"en-de": "English", "fr-de": "French"}

app = FastAPI(title="Wortkarten extraction service", version="0.1.0")


@app.get("/healthz", include_in_schema=False)
def healthz() -> dict:
    return {"status": "ok"}


def require_api_key(request: Request) -> None:
    if not API_KEY:
        if ALLOW_UNAUTHENTICATED:
            return
        raise HTTPException(status_code=503, detail="The service has no API key configured.")
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not token or not hmac.compare_digest(token.encode("utf-8"), API_KEY.encode("utf-8")):
        raise HTTPException(status_code=401, detail="Invalid or missing bearer token.")


_request_times: defaultdict[str, deque] = defaultdict(deque)
_rate_lock = threading.Lock()


def check_rate_limit(request: Request) -> None:
    forwarded = request.headers.get("x-forwarded-for", "")
    client_ip = forwarded.split(",")[0].strip() or (request.client.host if request.client else "unknown")
    now = time.monotonic()
    with _rate_lock:
        times = _request_times[client_ip]
        while times and now - times[0] >= 60.0:
            times.popleft()
        if len(times) >= RATE_LIMIT_PER_MINUTE:
            raise HTTPException(status_code=429, detail="Rate limit exceeded; retry in a minute.")
        times.append(now)


def build_prompt(language_pair: str) -> str:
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


def call_provider(image: bytes, content_type: str, language_pair: str) -> str:
    if not VERTEX_PROJECT and not GEMINI_API_KEY:
        raise HTTPException(status_code=503, detail="No model provider is configured on the service.")
    client = get_provider_client()
    try:
        response = client.models.generate_content(
            model=MODEL,
            contents=[types.Part.from_bytes(data=image, mime_type=content_type), build_prompt(language_pair)],
            config=types.GenerateContentConfig(temperature=0.0, response_mime_type="text/plain"),
        )
    except Exception as exc:
        logger.warning("provider call failed: %r", exc)
        raise HTTPException(status_code=502, detail="The model provider failed to process this page.") from exc
    text = getattr(response, "text", None)
    if not isinstance(text, str) or not text.strip():
        raise HTTPException(status_code=502, detail="The model provider returned an empty response.")
    return text


_provider_client = None


def get_provider_client():
    global _provider_client
    if _provider_client is not None:
        return _provider_client
    from google.genai import Client, types

    http_options = types.HttpOptions(timeout=PROVIDER_TIMEOUT_MS)
    if VERTEX_PROJECT:
        _provider_client = Client(vertexai=True, project=VERTEX_PROJECT, location=VERTEX_LOCATION, http_options=http_options)
    else:
        _provider_client = Client(api_key=GEMINI_API_KEY, http_options=http_options)
    return _provider_client


def sanitize_tsv(text: str, language_pair: str) -> tuple[str, int]:
    column = LANGUAGE_COLUMNS[language_pair]
    cleaned = text.strip()
    fenced = re.fullmatch(r"```[a-zA-Z0-9_-]*\s*\n(.*)\n?```", cleaned, flags=re.DOTALL)
    if fenced:
        cleaned = fenced.group(1).strip()
    lines = [line for line in cleaned.replace("\r\n", "\n").replace("\r", "\n").split("\n") if line.strip()]
    if lines:
        header = [cell.strip().lstrip("\ufeff").casefold() for cell in lines[0].split("\t")]
        if header == ["german", column.casefold()]:
            lines = lines[1:]
    rows = []
    dropped = 0
    for line in lines:
        cells = [cell.strip() for cell in line.split("\t")]
        if len(cells) == 2 and cells[0] and cells[1] and len(cells[0]) <= 300 and len(cells[1]) <= 300:
            rows.append(cells[0] + "\t" + cells[1])
        else:
            dropped += 1
    if not rows:
        raise HTTPException(status_code=502, detail="The model returned no usable vocabulary rows.")
    tsv = "German\t" + column + "\n" + "\n".join(rows) + "\n"
    if len(tsv.encode("utf-8")) > MAX_TSV_BYTES:
        raise HTTPException(status_code=502, detail="The model response exceeded the TSV size limit.")
    return tsv, dropped


@app.post("/", include_in_schema=False)
@app.post("/extract")
async def extract(request: Request, image: UploadFile = File(...), language_pair: str = Form(...), format: str = Form(...)) -> dict:
    require_api_key(request)
    check_rate_limit(request)
    if format != "tsv":
        raise HTTPException(status_code=422, detail="Only format=tsv is supported.")
    if language_pair not in LANGUAGE_COLUMNS:
        raise HTTPException(status_code=422, detail="language_pair must be 'en-de' or 'fr-de'.")
    if image.content_type not in ALLOWED_IMAGE_TYPES:
        raise HTTPException(status_code=415, detail="image must be image/jpeg, image/png, or image/webp.")
    image_bytes = await image.read(MAX_IMAGE_BYTES + 1)
    if not image_bytes or len(image_bytes) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="The image must be between 1 byte and 12 MB.")
    started = time.monotonic()
    try:
        raw = call_provider(image_bytes, image.content_type, language_pair)
        tsv, dropped = sanitize_tsv(raw, language_pair)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail="The model provider failed to process this page.") from exc
    logger.info(
        "extract ok language_pair=%s image_bytes=%d rows=%d dropped=%d seconds=%.1f",
        language_pair, len(image_bytes), tsv.count(chr(10)) - 1, dropped, time.monotonic() - started,
    )
    return {"tsv": tsv, "rows_dropped": dropped}
