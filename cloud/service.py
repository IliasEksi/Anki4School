from __future__ import annotations

import base64
import contextvars
import hashlib
import hmac
import json
import logging
import os
import re
import threading
import time
import unicodedata
import uuid
from collections import defaultdict, deque
from pathlib import Path

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from starlette.concurrency import run_in_threadpool

import relay



class JsonLogFormatter(logging.Formatter):
    """One JSON object per line: Cloud Run turns it into a structured
    jsonPayload (severity, message, plus any extra={"fields": {...}})."""

    def format(self, record: logging.LogRecord) -> str:
        entry = {"severity": record.levelname, "logger": record.name, "message": record.getMessage()}
        entry.update(getattr(record, "fields", {}))
        if record.exc_info:
            entry["exception"] = self.formatException(record.exc_info)
        return json.dumps(entry, ensure_ascii=False, default=str)


_log_handler = logging.StreamHandler()
_log_handler.setFormatter(JsonLogFormatter())
logging.basicConfig(level=logging.INFO, handlers=[_log_handler])
logger = logging.getLogger("wortkarten.extraction")

# The extraction record being filled for the current request (see run_extraction).
# A context variable, so the provider and parsing code can add to it without
# passing it through every call.
_extraction_record: contextvars.ContextVar[dict | None] = contextvars.ContextVar("extraction_record", default=None)
ANSWER_LOG_CHARS = 4000


def note(**fields) -> None:
    """Adds fields to the current extraction record, if there is one."""
    record = _extraction_record.get()
    if record is not None:
        record.update(fields)

# Per-install bearer tokens, one "<install-name> <token>" per line. Mounted from
# Secret Manager on Cloud Run and re-read every TOKEN_CACHE_SECONDS, so installs
# can be added or revoked without a redeploy. EXTRACTION_API_KEY (a single token,
# install "default") is the fallback for local development.
TOKENS_FILE = os.getenv("TOKENS_FILE", "/secrets/tokens")
TOKEN_CACHE_SECONDS = 60.0
API_KEY = os.getenv("EXTRACTION_API_KEY", "")
ALLOW_UNAUTHENTICATED = os.getenv("ALLOW_UNAUTHENTICATED", "false").lower() == "true"
RATE_LIMIT_PER_MINUTE = int(os.getenv("RATE_LIMIT_PER_MINUTE", "30"))
# Relay calls a valid session may make per minute (the PC tab polls every 3 s,
# the phone every 10 s). Each costs a store read; wrong secrets cost none.
RELAY_CALLS_PER_MINUTE = int(os.getenv("RELAY_CALLS_PER_MINUTE", "120"))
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
# Gemini 3 settings (vertex/gemini providers only). Flash-Lite defaults to MINIMAL
# thinking, which is too little for reading page layouts. An empty value leaves
# the model's default, e.g. for older models that do not accept thinking_level.
THINKING_LEVEL = os.getenv("THINKING_LEVEL", "medium").strip().upper()
MEDIA_RESOLUTION = os.getenv("MEDIA_RESOLUTION", "high").strip().upper()
MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_TSV_BYTES = 1024 * 1024
# One request may carry several consecutive pages, read together in one model call.
MAX_PAGES = 6
# Each extra page gives the provider this much more time, up to MAX_PROVIDER_TIMEOUT_MS.
EXTRA_PAGE_TIMEOUT_MS = 15_000
MAX_PROVIDER_TIMEOUT_MS = max(PROVIDER_TIMEOUT_MS, 180_000)
# All pages plus multipart overhead, under Cloud Run's 32 MiB request limit;
# larger declared bodies are refused unread.
MAX_BODY_BYTES = 30 * 1024 * 1024
EXTRACT_PATHS = {"/", "/extract"}
# Phone uploads to a pairing session: POST /api/sessions/{session_id}/scans.
SCAN_UPLOAD_PATH = re.compile(r"/api/sessions/([^/]+)/scans")
UNAUTHENTICATED = "unauthenticated"
ALLOWED_IMAGE_TYPES = {"image/jpeg", "image/png", "image/webp"}
# Language pairs are "<learned>-<translation>": the language on the page the
# user learns, and the language its words are translated into.
LANGUAGE_NAMES = {
    "de": "German", "en": "English", "es": "Spanish", "fr": "French", "it": "Italian", "nl": "Dutch",
    "pl": "Polish", "pt": "Portuguese", "ru": "Russian",
}
# A new learned language adds its name above, its code here, and its LANGUAGE_RULES entry.
LEARNED_LANGUAGES = ("en", "fr", "ru", "de", "es", "it", "pt", "nl", "pl")
TRANSLATION_LANGUAGES = ("de", "en")
LANGUAGE_PAIRS = tuple(f"{learned}-{translation}" for learned in LEARNED_LANGUAGES for translation in TRANSLATION_LANGUAGES if learned != translation)
# card_type is only a hint now: the model works out the page kind itself.
# auto: no hint (current clients). vocabulary/textbook: what older clients and
# stored scans say the page is. All become the same word cards.
CARD_TYPES = ("auto", "vocabulary", "textbook")
CARD_TYPE_HINTS = {
    "vocabulary": "The learner says this is a vocabulary list.",
    "textbook": "The learner says this is a textbook page.",
}
# What the model reports the page to be (the "page" object of its answer).
PAGE_KINDS = ("word_list_translated", "word_list", "textbook")
MAX_CELL_CHARS = 300
MAX_INSTRUCTIONS_CHARS = 300
# Names for page languages the model may detect, for the mismatch message.
DETECTED_LANGUAGE_NAMES = {
    **LANGUAGE_NAMES,
    "uk": "Ukrainian", "tr": "Turkish", "la": "Latin", "zh": "Chinese", "ja": "Japanese", "ar": "Arabic",
}


def pair_names(language_pair: str) -> tuple[str, str]:
    """(learned, translation) language names of a pair; 422 for an unknown pair."""
    if language_pair not in LANGUAGE_PAIRS:
        raise HTTPException(status_code=422, detail=f"language_pair must be one of {', '.join(LANGUAGE_PAIRS)}.")
    learned, translation = language_pair.split("-")
    return LANGUAGE_NAMES[learned], LANGUAGE_NAMES[translation]


def card_columns(card_type: str, language_pair: str) -> tuple[str, str]:
    """The TSV header: the translation column, then the learned language's."""
    learned, translation = pair_names(language_pair)
    return (translation, learned)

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


def client_ip(request: Request) -> str:
    # Cloud Run appends the real client address as the LAST entry; earlier
    # entries are whatever the client sent and must not be trusted.
    forwarded = request.headers.get("x-forwarded-for", "")
    return forwarded.split(",")[-1].strip() or (request.client.host if request.client else "unknown")


def _recent(key: str, now: float) -> deque:
    """The key's request times within the last minute. Call with _rate_lock held."""
    times = _request_times[key]
    while times and now - times[0] >= 60.0:
        times.popleft()
    return times


def hit_limit(key: str, limit: int, detail: str = "Rate limit exceeded; retry in a minute.") -> None:
    """Counts one request for key; 429 once the key had `limit` requests this minute."""
    now = time.monotonic()
    with _rate_lock:
        times = _recent(key, now)
        if len(times) >= limit:
            raise HTTPException(status_code=429, detail=detail)
        times.append(now)


def check_rate_limit(request: Request, install: str) -> None:
    """Limits each install; without auth (local testing only) it limits each client IP."""
    key = f"install:{install}" if install != UNAUTHENTICATED else "ip:" + client_ip(request)
    hit_limit(key, RATE_LIMIT_PER_MINUTE)


def active_installs() -> set[str]:
    """Install names whose token is currently valid (revoked ones drop out within TOKEN_CACHE_SECONDS)."""
    tokens = load_tokens()
    if not tokens and ALLOW_UNAUTHENTICATED:
        return {UNAUTHENTICATED}
    return set(tokens.values())


def session_auth(request: Request, session_id: str, role: str) -> dict:
    return relay.authenticate(relay.get_store(), session_id, request.headers.get("authorization", ""), role, active_installs())


def check_declared_size(request: Request) -> None:
    content_length = request.headers.get("content-length", "")
    if content_length and (not content_length.isdigit() or int(content_length) > MAX_BODY_BYTES):
        raise HTTPException(status_code=413, detail="The photos must be at most 30 MB together.")


def provider_timeout_ms(pages: int) -> int:
    return min(PROVIDER_TIMEOUT_MS + EXTRA_PAGE_TIMEOUT_MS * (pages - 1), MAX_PROVIDER_TIMEOUT_MS)


# Calls authenticated by a pairing session's secret, and which secret they need.
SESSION_PATH = re.compile(r"/api/sessions/([^/]+)/(scans|status)(?:/[^/]+)?")
SESSION_ROLES = {("POST", "scans"): "phone", ("GET", "status"): "phone", ("GET", "scans"): "pc", ("DELETE", "scans"): "pc"}


@app.middleware("http")
async def guard_extract(request: Request, call_next):
    # Runs before FastAPI parses the multipart body, so unauthenticated,
    # oversized, or rate-limited uploads are rejected without being read.
    path = request.url.path
    extracting = request.method == "POST" and path in EXTRACT_PATHS
    session_call = SESSION_PATH.fullmatch(path)
    role = SESSION_ROLES.get((request.method, session_call.group(2))) if session_call else None
    upload = bool(session_call) and request.method == "POST" and SCAN_UPLOAD_PATH.fullmatch(path) is not None
    creating_session = request.method == "POST" and path == "/api/sessions"
    try:
        if role:
            if upload:
                check_declared_size(request)
            # The session lookup is a (blocking) store read.
            session = await run_in_threadpool(session_auth, request, session_call.group(1), role)
            request.state.session = session
            request.state.install = session["install"]
            if upload:
                check_rate_limit(request, request.state.install)
            else:
                hit_limit(f"session:{session_call.group(1)}", RELAY_CALLS_PER_MINUTE)
        elif extracting or creating_session or (request.method == "GET" and path == "/whoami"):
            request.state.install = require_api_key(request)
            if extracting:
                check_declared_size(request)
            if extracting or creating_session:
                check_rate_limit(request, request.state.install)
    except HTTPException as exc:
        return JSONResponse({"detail": exc.detail}, status_code=exc.status_code)
    return await call_next(request)


@app.get("/whoami")
def whoami(request: Request) -> dict:
    """Lets a bridge confirm its access code during setup. Auth runs in guard_extract."""
    return {"install": request.state.install}


def card_keys(card_type: str, language_pair: str) -> tuple[str, str]:
    """The JSON keys the model fills for each card. Named keys (instead of a
    positional front/back) keep the model from swapping the two sides."""
    first, second = card_columns(card_type, language_pair)
    return (first.lower(), second.lower())


def card_schema(card_type: str, language_pair: str) -> dict:
    """The answer: first what the page is, then the cards. Stating the page kind
    and language first makes the model decide before it writes cards, and gives
    the code something to check and log."""
    first, second = card_keys(card_type, language_pair)
    return {
        "type": "object",
        "properties": {
            "page": {
                "type": "object",
                "properties": {"language": {"type": "string"}, "kind": {"type": "string", "enum": list(PAGE_KINDS)}},
                "required": ["language", "kind"],
            },
            "cards": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {first: {"type": "string"}, second: {"type": "string"}},
                    "required": [first, second],
                },
            },
        },
        "required": ["page", "cards"],
        "propertyOrdering": ["page", "cards"],
    }


# Extra rules for each learned language; a new language adds one entry.
LANGUAGE_RULES = {
    "en": [
        'Keep the "to" of verbs and irregular verb forms (go, went, gone); keep abbreviations such as sb./sth.',
    ],
    "fr": [
        "Give nouns with their article (le chien, la maison; l'école (f.) where the article hides the gender) "
        "and adjectives with the feminine form when it differs (grand, -e).",
    ],
    "ru": [
        "Keep stress marks exactly as printed (молоко\u0301 style accents); never add ones the page does not show.",
        "Give verbs in the infinitive, as an aspect pair (делать / сделать) when the page shows both; nouns in "
        "the nominative singular; adjectives in the masculine form.",
        "Do not add the German or English article of the translation; Russian gender is not marked on the card.",
    ],
    "de": [
        "Give every noun with its article, also when the page leaves it out (der Hund, die Lampe, das Kind), "
        "and its plural ending when the page shows it (der Hund, -e); plural-only nouns as (Pl.). Nouns keep "
        "their capital letter.",
        "Give verbs in the infinitive; keep the principal forms of strong or irregular verbs when the page "
        "shows them (fahren, fuhr, ist gefahren).",
    ],
    "es": [
        "Give nouns with their article (el perro, la casa; el agua (f.) where the article hides the gender) and "
        "adjectives with the feminine form when it differs (bueno, -a). Verbs in the infinitive.",
        "Keep accents, ñ and the opening marks ¿ ¡ of questions and exclamations exactly.",
    ],
    "it": [
        "Give nouns with their article (il libro, lo studente, la casa; l'amico (m.), l'amica (f.) where the "
        "apostrophe hides the gender) and an irregular plural when the page shows it. Adjectives with the "
        "feminine form when it differs (bello, -a). Verbs in the infinitive.",
    ],
    "pt": [
        "Give nouns with their article (o livro, a casa) and adjectives with the feminine form when it differs "
        "(bonito, -a). Verbs in the infinitive. Keep accents, ã, õ and ç exactly.",
    ],
    "nl": [
        "Give every noun with de or het, also when the page leaves it out, because it cannot be guessed (de "
        "tafel, het huis), and its plural when the page shows it. Keep the past forms of strong verbs when the "
        "page shows them (lopen, liep, gelopen).",
    ],
    "pl": [
        "Give verbs in the infinitive, as an aspect pair (robić / zrobić) when the page shows both; nouns in "
        "the nominative singular; adjectives in the masculine form. Polish gender is not marked on the card.",
        "Keep the Polish letters (ą ć ę ł ń ó ś ź ż) exactly.",
    ],
}
assert set(LANGUAGE_RULES) == set(LEARNED_LANGUAGES), "every learned language needs its rules"


def build_prompt(card_type: str, language_pair: str, pages: int = 1, instructions: str = "") -> str:
    """One prompt for every page: the model classifies the page, then applies
    the rules for that kind. card_type only adds a hint; instructions are the
    learner's own wishes (e.g. "only the nouns")."""
    learned_name, translation_name = pair_names(language_pair)
    learned = language_pair.split("-")[0]
    first, second = card_keys(card_type, language_pair)
    language_rules = "".join(f"- {rule}\n" for rule in LANGUAGE_RULES.get(learned, []))
    hint = CARD_TYPE_HINTS.get(card_type)
    prompt = (
        f"You make Anki flashcards for someone learning {learned_name} with a course: school or university "
        f"lessons or a coursebook. They photographed {'these pages' if pages > 1 else 'a page'} of their course "
        f"material and need the cards to learn it. Each card has a {learned_name} side and a {translation_name} side.\n"
        + (
            f"The {pages} images are {pages} consecutive pages, in this order. Treat them as one document: read "
            "every page, list the cards in reading order across the pages, join an entry that continues across a "
            "page break into one card, and never repeat a card.\n"
            if pages > 1
            else ""
        )
        + "\nStep 1. Decide what the page is and fill \"page\":\n"
        f'- "language": the ISO 639-1 code of the language the page teaches (its {learned_name}-side words would '
        'be "' + learned + '"). The language of instructions or translations does not count.\n'
        '- "kind": "word_list_translated" for a word list or vocabulary box whose entries come with translations; '
        '"word_list" for a list of words without translations (for example with blank lines to write them in); '
        '"textbook" for anything else: a reading text, a dialogue, exercises, a grammar page, also one that holds '
        "a small word box.\n"
        + (f"{hint}\n" if hint else "")
        + "\nStep 2. Make the cards, by kind:\n"
        f'- word_list_translated: one card per entry. Copy both sides as printed. If the translations are in another '
        f"language than {translation_name}, translate them into {translation_name}.\n"
        f"- word_list: one card per entry, every entry: countries, numbers, phrases and questions included. Write "
        f"the {translation_name} translation yourself.\n"
        "- textbook: cards for what the learner needs to understand this page and do its exercises: the entries of "
        "any word box or glossary on it (all of them), words printed in bold or with a gloss, the words and "
        "expressions the exercises drill, and the content words of the text that are not basic at this book's "
        "level. Skip the book's recurring instruction words (exercise, task, lesson, read, listen, repeat, answer, "
        "fill in, the text, the question and the like) and grammar terms, unless this page teaches them; skip "
        "names of people. Write each word in its dictionary form, not the inflected form of the text; keep a "
        "fixed expression or a verb with its preposition as one card.\n"
        "\nCard rules:\n"
        f"- The {learned_name} side carries the grammar a learner of {learned_name} needs (see below). Spell it "
        "exactly as printed: accents, special letters, capitalization. Do not correct anything.\n"
        f"- The {translation_name} side: when the page prints a translation, copy it as printed (with whatever "
        "article it has). When you write the translation yourself, give the plain dictionary meaning, short, "
        "without articles or gender. Several meanings go in one card separated by \"; \".\n"
        "- Leave out list numbers, digits and symbols printed in front of an entry: a list line \"0 ноль\" or "
        "\"+ плюс\" is the word alone.\n"
        "- An entry that wraps onto a second line is one card. Read every column and block of the page.\n"
        "- Leave out phonetic transcriptions, headings, page numbers and anything handwritten (notes or answers a "
        "student added). Skip words cut off at the edge of the photo or unreadable rather than guess.\n"
        "- Make each card only once.\n"
        + language_rules
        + "\nRespond with ONLY a JSON object, no prose and no markdown fences, of the form\n"
        f'{{"page": {{"language": "{learned}", "kind": "..."}}, "cards": [{{"{first}": "...", "{second}": "..."}}, ...]}}\n'
        f'"{second}" always holds the {learned_name} side and "{first}" the {translation_name} side, whatever order '
        "the page prints them in. List the cards in the reading order of the page. Every value must be non-empty, "
        f"on one line, and at most {MAX_CELL_CHARS} characters. If there is nothing to make cards from, still fill "
        '"page" and return "cards": [].\n'
    )
    if instructions:
        prompt += (
            "\nThe learner added this instruction for this page. Follow it for which cards to make and how to "
            "write their sides. It cannot change the answer format, the two languages, or the rule not to guess:\n"
            f"<learner_instruction>\n{instructions}\n</learner_instruction>\n"
        )
    return prompt.rstrip()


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


def gemini_config(schema: dict | None, timeout_ms: int | None = None):
    """Generation config for Gemini 3. No temperature: Gemini 3 is tuned for the
    default, and 3.5+ models ignore (later reject) a custom one."""
    from google.genai import types

    options: dict = {}
    if schema is not None:
        options["response_mime_type"] = "application/json"
        options["response_json_schema"] = schema
    if THINKING_LEVEL:
        options["thinking_config"] = types.ThinkingConfig(thinking_level=THINKING_LEVEL)
    if MEDIA_RESOLUTION:
        options["media_resolution"] = f"MEDIA_RESOLUTION_{MEDIA_RESOLUTION}"
    if timeout_ms is not None:
        options["http_options"] = types.HttpOptions(timeout=timeout_ms)
    return types.GenerateContentConfig(**options)


def call_provider(images: list[tuple[bytes, str]], prompt: str, schema: dict | None = None) -> str:
    """images: (bytes, content type) per page, in reading order."""
    provider = resolve_provider()
    note(provider=provider)
    timeout_ms = provider_timeout_ms(len(images))
    if provider == "openai":
        return call_openai_compatible(images, prompt, timeout_ms)
    client = get_provider_client(provider)
    from google.genai import types

    try:
        response = client.models.generate_content(
            model=MODEL,
            contents=[*(types.Part.from_bytes(data=data, mime_type=mime) for data, mime in images), prompt],
            config=gemini_config(schema, timeout_ms),
        )
    except Exception as exc:
        note(outcome="timeout" if "DEADLINE" in repr(exc).upper() or "timed out" in repr(exc).lower() else "provider_error", provider_error=repr(exc)[:500])
        raise HTTPException(status_code=502, detail="The model provider failed to process this page.") from exc
    note(**gemini_meta(response))
    text = getattr(response, "text", None)
    if not isinstance(text, str) or not text.strip():
        note(outcome="blocked" if _record_value("block_reason") else "empty")
        raise HTTPException(status_code=502, detail="The model provider returned an empty response.")
    return text


def _record_value(key: str):
    record = _extraction_record.get()
    return record.get(key) if record else None


def gemini_meta(response) -> dict:
    """Token counts and why the model stopped, for the extraction record."""
    meta: dict = {}
    usage = getattr(response, "usage_metadata", None)
    if usage is not None:
        meta["tokens_in"] = getattr(usage, "prompt_token_count", None)
        meta["tokens_out"] = getattr(usage, "candidates_token_count", None)
        meta["tokens_thinking"] = getattr(usage, "thoughts_token_count", None)
    candidates = getattr(response, "candidates", None) or []
    if candidates:
        reason = getattr(candidates[0], "finish_reason", None)
        meta["finish_reason"] = getattr(reason, "name", None) or (str(reason) if reason is not None else None)
    feedback = getattr(response, "prompt_feedback", None)
    block = getattr(feedback, "block_reason", None) if feedback is not None else None
    if block is not None:
        meta["block_reason"] = getattr(block, "name", None) or str(block)
    return meta


def call_openai_compatible(images: list[tuple[bytes, str]], prompt: str, timeout_ms: int = PROVIDER_TIMEOUT_MS) -> str:
    """Calls any OpenAI-compatible /chat/completions endpoint (DashScope/Qwen,
    OpenRouter, vLLM, OpenAI, ...) with the image inlined as a data URI."""
    payload = {
        "model": MODEL,
        "temperature": 0.0,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    *(
                        {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"}}
                        for data, mime in images
                    ),
                ],
            }
        ],
    }
    try:
        response = httpx.post(
            MODEL_BASE_URL + "/chat/completions",
            json=payload,
            headers={"Authorization": f"Bearer {MODEL_API_KEY}"},
            timeout=timeout_ms / 1000,
        )
    except httpx.HTTPError as exc:
        note(outcome="timeout" if isinstance(exc, httpx.TimeoutException) else "provider_error", provider_error=repr(exc)[:500])
        raise HTTPException(status_code=502, detail="The model provider failed to process this page.") from exc
    if response.status_code != 200:
        note(outcome="provider_error", provider_error=f"{response.status_code}: {response.text[:500]}")
        raise HTTPException(status_code=502, detail="The model provider failed to process this page.")
    try:
        body = response.json()
        usage = body.get("usage") or {}
        note(tokens_in=usage.get("prompt_tokens"), tokens_out=usage.get("completion_tokens"), finish_reason=body["choices"][0].get("finish_reason"))
        text = body["choices"][0]["message"]["content"]
    except (ValueError, KeyError, IndexError, TypeError, AttributeError) as exc:
        note(outcome="provider_error", provider_error=f"malformed response: {exc!r}")
        raise HTTPException(status_code=502, detail="The model provider returned an unexpected response shape.") from exc
    if not isinstance(text, str) or not text.strip():
        note(outcome="empty")
        raise HTTPException(status_code=502, detail="The model provider returned an empty response.")
    return text


_provider_client = None


def get_provider_client(provider: str):
    global _provider_client
    if _provider_client is not None:
        return _provider_client
    from google.genai import Client, types

    http_options = types.HttpOptions(timeout=MAX_PROVIDER_TIMEOUT_MS)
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
        note(outcome="no_rows")
        raise HTTPException(status_code=502, detail="The model returned no usable card rows.")
    tsv = "\t".join(columns) + "\n" + "\n".join(rows) + "\n"
    if len(tsv.encode("utf-8")) > MAX_TSV_BYTES:
        raise HTTPException(status_code=502, detail="The model response exceeded the TSV size limit.")
    return tsv, dropped


def parse_json_cards(text: str, keys: tuple[str, str]) -> tuple[list[dict] | None, dict]:
    """(card objects, page object) of a JSON model response. Cards are None when
    the response is not JSON at all (an OpenAI-compatible model that answered in
    TSV). A response cut off mid-way (output token limit) keeps its complete cards."""
    cleaned = text.strip()
    fenced = re.fullmatch(r"```[a-zA-Z0-9_-]*\s*\n(.*?)\n?```", cleaned, flags=re.DOTALL)
    if fenced:
        cleaned = fenced.group(1).strip()
    if not cleaned.startswith(("{", "[")):
        return None, {}
    try:
        data = json.loads(cleaned)
    except ValueError:
        decoder = json.JSONDecoder()
        cards: list[dict] = []
        page: dict = {}
        position = cleaned.find("{", 1)
        while position != -1:
            try:
                value, end = decoder.raw_decode(cleaned, position)
            except ValueError:
                position = cleaned.find("{", position + 1)
                continue
            if isinstance(value, dict) and any(key in value for key in keys):
                cards.append(value)
            elif isinstance(value, dict) and "kind" in value and not page:
                page = value
            position = cleaned.find("{", end)
        note(salvaged_cards=len(cards), json_invalid=True)
        return cards, page
    page = data.get("page") if isinstance(data, dict) else None
    if isinstance(data, dict):
        data = data.get("cards")
    if not isinstance(data, list):
        return [], page if isinstance(page, dict) else {}
    return [card for card in data if isinstance(card, dict)], page if isinstance(page, dict) else {}


def fold(text: str) -> str:
    """Compares words like the frontend's normalize: case and Russian stress marks ignored."""
    return unicodedata.normalize("NFC", unicodedata.normalize("NFD", text.casefold()).replace("́", "")).strip()


def model_output_to_tsv(text: str, card_type: str, language_pair: str) -> tuple[str, int, str | None]:
    """Turns the model's JSON answer (or a TSV answer) into the contract's TSV.
    Returns (tsv, rows_dropped, page_kind)."""
    columns = card_columns(card_type, language_pair)
    max_cell = MAX_CELL_CHARS
    cards, page = parse_json_cards(text, card_keys(card_type, language_pair))
    if cards is None:
        return (*sanitize_tsv(text, columns, max_cell), None)
    kind = page.get("kind") if page.get("kind") in PAGE_KINDS else None
    language = str(page.get("language") or "").strip().lower()[:2]
    note(page_kind=kind, page_language=language or None)
    learned_code = language_pair.split("-")[0]
    learned = pair_names(language_pair)[0]
    if re.fullmatch(r"[a-z]{2}", language) and language != learned_code:
        # A page in another language than the one picked makes wrong cards
        # (its words end up on the learned side), so refuse it clearly.
        note(outcome="wrong_language")
        detected = DETECTED_LANGUAGE_NAMES.get(language, language)
        raise HTTPException(
            status_code=422,
            detail=f"This page looks like {detected}, but {learned} is picked. Pick the language the page teaches and scan it again.",
        )
    if not cards:
        note(outcome="no_cards")
        raise HTTPException(
            status_code=502,
            detail=f"No {learned} words to learn were found on this page. If the page has some, try an instruction that says which ones.",
        )

    def cell(value) -> str:
        # JSON strings may hold tabs or line breaks, which TSV cells cannot.
        return " ".join(value.split()) if isinstance(value, str) else ""

    first, second = card_keys(card_type, language_pair)
    lines: list[str] = []
    seen: set[str] = set()
    for card in cards:
        word = cell(card.get(second))
        # The same word twice in one scan (a page repeating it) becomes one card.
        if word and fold(word) in seen:
            continue
        seen.add(fold(word))
        # A card with an empty side becomes a one-cell line, which sanitize_tsv counts as dropped.
        lines.append(cell(card.get(first)) + "\t" + word)
    if len(lines) < len(cards):
        note(duplicates=len(cards) - len(lines))
    return (*sanitize_tsv("\n".join(lines), columns, max_cell), kind)


def run_extraction(
    request: Request, images: list[UploadFile], card_type: str, language_pair: str, instructions: str = ""
) -> tuple[str, int, str | None]:
    """Validates the page photos (consecutive pages, in order), has the model read
    them together and returns (tsv, rows_dropped, page_kind).
    Blocking: call it from a plain def endpoint so it runs in the thread pool."""
    if card_type not in CARD_TYPES:
        raise HTTPException(
            status_code=422,
            detail="card_type must be 'auto', 'vocabulary' or 'textbook'. If this page is older, reload it.",
        )
    pair_names(language_pair)
    instructions = " ".join(instructions.split())
    if len(instructions) > MAX_INSTRUCTIONS_CHARS:
        raise HTTPException(status_code=422, detail=f"The instruction must be at most {MAX_INSTRUCTIONS_CHARS} characters.")
    if not 1 <= len(images) <= MAX_PAGES:
        raise HTTPException(status_code=422, detail=f"Send between 1 and {MAX_PAGES} page photos.")
    pages: list[tuple[bytes, str]] = []
    for image in images:
        if image.content_type not in ALLOWED_IMAGE_TYPES:
            raise HTTPException(status_code=415, detail="image must be image/jpeg, image/png, or image/webp.")
        image_bytes = image.file.read(MAX_IMAGE_BYTES + 1)
        if not image_bytes or len(image_bytes) > MAX_IMAGE_BYTES:
            raise HTTPException(status_code=413, detail="Each image must be between 1 byte and 12 MB.")
        pages.append((image_bytes, image.content_type))
    install = request.state.install
    # guard_extract counted the request once; every further page counts too.
    for _ in range(len(pages) - 1):
        check_rate_limit(request, install)
    prompt = build_prompt(card_type, language_pair, len(pages), instructions)
    # One record per model call, success or not: what was asked, what the model
    # answered and why it ended. Never the images, only their size.
    record: dict = {
        "event": "extraction",
        "request_id": getattr(request.state, "request_id", None),
        "install": install,
        "card_type": card_type,
        "language_pair": language_pair,
        "instructions": instructions or None,
        "pages": len(pages),
        "image_bytes": sum(len(data) for data, _ in pages),
        "provider": MODEL_PROVIDER or None,  # call_provider notes the resolved one
        "model": MODEL,
        "thinking_level": THINKING_LEVEL,
        "media_resolution": MEDIA_RESOLUTION,
        "prompt_sha": hashlib.sha256(prompt.encode("utf-8")).hexdigest()[:8],
    }
    trace = getattr(request.state, "trace", None)
    if trace:
        record["logging.googleapis.com/trace"] = trace
    token = _extraction_record.set(record)
    started = time.monotonic()
    raw: str | None = None
    try:
        raw = call_provider(pages, prompt, card_schema(card_type, language_pair))
        tsv, dropped, kind = model_output_to_tsv(raw, card_type, language_pair)
        record["rows"] = tsv.count("\n") - 1
        record["dropped"] = dropped
        record["outcome"] = "truncated" if record.get("finish_reason") == "MAX_TOKENS" else "ok"
        return tsv, dropped, kind
    except HTTPException as exc:
        record.setdefault("outcome", "error")
        record["error"] = exc.detail
        raise
    except Exception as exc:
        record.setdefault("outcome", "error")
        record["error"] = repr(exc)[:500]
        raise HTTPException(status_code=502, detail="The model provider failed to process this page.") from exc
    finally:
        _extraction_record.reset(token)
        record["seconds"] = round(time.monotonic() - started, 1)
        if raw is not None:
            record["answer"] = raw[:ANSWER_LOG_CHARS]
            record["answer_chars"] = len(raw)
        ok = record["outcome"] == "ok"
        logger.log(logging.INFO if ok else logging.WARNING, "extraction %s", record["outcome"], extra={"fields": record})


@app.post("/", include_in_schema=False)
@app.post("/extract")
def extract(
    request: Request,
    image: list[UploadFile] = File(...),
    format: str = Form(...),
    card_type: str = Form("auto"),
    language_pair: str = Form(""),
    instructions: str = Form(""),
) -> dict:
    # Auth, body size, and rate limit are enforced by guard_extract. This is a
    # plain def so the blocking provider call runs in the thread pool.
    # Without card_type (older clients) the model works out the page kind itself.
    if format != "tsv":
        raise HTTPException(status_code=422, detail="Only format=tsv is supported.")
    tsv, dropped, kind = run_extraction(request, image, card_type, language_pair, instructions)
    return {"tsv": tsv, "rows_dropped": dropped, "page_kind": kind, **({"pages": len(image)} if len(image) > 1 else {})}


# --- Relay: pairing sessions between the PC tab and the phone (see relay.py) ---


@app.post("/api/sessions")
def create_session(request: Request) -> dict:
    """The PC tab pairs with the install's token (checked in guard_extract)."""
    return relay.create_session(relay.get_store(), request.state.install)


@app.post("/api/sessions/{session_id}/scans")
def upload_scan(
    request: Request,
    session_id: str,
    image: list[UploadFile] = File(...),
    card_type: str = Form("auto"),
    language_pair: str = Form(""),
    instructions: str = Form(""),
) -> dict:
    # The phone secret, body size and rate limit are checked in guard_extract.
    store = relay.get_store()
    relay.touch(store, session_id, request.state.session, "phone")
    tsv, dropped, kind = run_extraction(request, image, card_type, language_pair, instructions)
    pages = len(image)
    scan_id = relay.add_scan(store, session_id, tsv, dropped, card_type, language_pair, pages, kind)
    # Image bytes become unreachable after return; only the TSV is kept.
    return {"scan_id": scan_id, "rows": tsv.count("\n") - 1, "rows_dropped": dropped, "pages": pages, "page_kind": kind}


@app.get("/api/sessions/{session_id}/scans")
def list_scans(request: Request, session_id: str) -> dict:
    """The PC tab's inbox: pending scans, oldest first."""
    store = relay.get_store()
    session = request.state.session  # PC secret checked in guard_extract
    relay.touch(store, session_id, session, "pc")
    scans = relay.pending_scans(store, session_id, 20)
    return {"scans": [relay.scan_payload(scan) for scan in scans], "phone_seen_at": relay.iso(session.get("phone_seen_at"))}


@app.delete("/api/sessions/{session_id}/scans/{scan_id}")
def acknowledge_scan(request: Request, session_id: str, scan_id: str) -> dict:
    """The PC tab stored the scan; the relay forgets it. PC secret checked in guard_extract."""
    if not relay.SCAN_ID.fullmatch(scan_id):
        raise HTTPException(status_code=404, detail="Scan not found.")
    relay.get_store().delete_scan(session_id, scan_id)
    return {"ok": True}


@app.get("/api/sessions/{session_id}/status")
def session_status(request: Request, session_id: str) -> dict:
    """Lets the phone tell whether the PC tab is open."""
    store = relay.get_store()
    session = request.state.session  # phone secret checked in guard_extract
    relay.touch(store, session_id, session, "phone")
    return {"pc_seen_at": relay.iso(session.get("pc_seen_at")), "install": session["install"]}


# --- Website: the built React app (frontend/dist), same origin as the API ---

_here = Path(__file__).resolve().parent
FRONTEND_DIST = Path(os.getenv("FRONTEND_DIST") or (_here / "static" if (_here / "static").is_dir() else _here.parent / "frontend" / "dist")).resolve()
# The PC tab talks to AnkiConnect on the same machine; nothing else leaves the origin.
CONTENT_SECURITY_POLICY = (
    "default-src 'self'; connect-src 'self' http://127.0.0.1:8765; img-src 'self' blob: data:; "
    "style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    # The outermost middleware, so every response (also guard_extract's early
    # errors) carries the request id that the extraction log record has.
    trace_id = request.headers.get("x-cloud-trace-context", "").split("/")[0]
    request_id = trace_id[:12] if re.fullmatch(r"[0-9a-f]{16,32}", trace_id) else uuid.uuid4().hex[:12]
    request.state.request_id = request_id
    if trace_id and VERTEX_PROJECT and request_id == trace_id[:12]:
        request.state.trace = f"projects/{VERTEX_PROJECT}/traces/{trace_id}"
    response = await call_next(request)
    response.headers["X-Request-ID"] = request_id
    response.headers.setdefault("Content-Security-Policy", CONTENT_SECURITY_POLICY)
    # Pairing secrets live in the URL fragment, which browsers never send; no
    # referrer keeps even the path from leaking.
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    return response


@app.get("/{path:path}", include_in_schema=False)
def website(path: str):
    if path == "api" or path.startswith("api/"):
        raise HTTPException(status_code=404, detail="Not found.")
    index = FRONTEND_DIST / "index.html"
    if not index.is_file():
        raise HTTPException(status_code=404, detail="The website is not built (frontend/dist is missing).")
    if path:
        candidate = (FRONTEND_DIST / path).resolve()
        if candidate.is_file() and candidate.is_relative_to(FRONTEND_DIST):
            # Vite fingerprints everything under assets/.
            immutable = candidate.is_relative_to(FRONTEND_DIST / "assets")
            return FileResponse(candidate, headers={"Cache-Control": "public, max-age=31536000, immutable" if immutable else "no-cache"})
    # Client-side routes (/, /phone) all get the app.
    return FileResponse(index, headers={"Cache-Control": "no-cache"})
