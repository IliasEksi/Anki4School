# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Wortkarten: a website, served by one hosted service (Cloud Run, in `cloud/`), that turns page photos into Anki cards. The **PC tab** (`/`, opened on the PC that runs Anki) is the bridge to Anki: it talks to AnkiConnect at `http://127.0.0.1:8765` directly from the browser. The **phone** (`/phone`, paired once through a QR code) only takes photos and uploads them to the service, which uses a multimodal LLM to return two-column TSV of word cards for a language pair `<learned>-<translation>` (learned `en`/`fr`/`ru`, translation `de`/`en`, e.g. `ru-de`) and a page kind (`card_type`): `vocabulary` (word pairs copied from a vocabulary list) or `textbook` (any page of a language textbook: the model picks the vocabulary the page teaches, in dictionary form, and translates it). The service relays the TSV to the PC tab, which flags duplicates against an Anki deck and adds confirmed new notes. Existing Anki notes are never modified or deleted. Phone and PC never connect to each other directly: no LAN, router or firewall setup.

## Commands

Python 3.11+ (CI uses 3.12), Node 20.19+/22.12+.

```bash
# Frontend (the service serves frontend/dist)
cd frontend && npm ci && npm test && npm run build   # test = vitest run; build = tsc --noEmit && vite build
cd frontend && npm run dev                           # Vite on 127.0.0.1:5173, proxies /api, /whoami, /extract to :8080

# Cloud service (website + extraction + relay)
python -m pip install -r cloud/requirements-dev.txt
cd cloud && EXTRACTION_API_KEY=test-key python -m pytest
cd cloud && python -m pytest tests/test_relay.py::test_name                       # single test
cd cloud && RELAY_STORE=memory EXTRACTION_API_KEY=test-key GEMINI_API_KEY=<key> uvicorn service:app --port 8080
cd cloud && ./smoke.sh <service-url> <install-token> page.jpg    # end-to-end check against a deployed service
PROJECT=<gcp-project> cloud/installs.sh add|remove|list [name]   # per-install tokens / access codes
PROJECT=<gcp-project> cloud/logs.sh <ref>|recent|failures       # extraction records (the app shows Ref: <ref> on failures)
docker build -f cloud/Dockerfile .                               # from the repo root: builds frontend + service

# Infra
cd infra && terraform fmt -check && terraform plan -var project_id=... -var state_bucket=...
```

Local access code for `EXTRACTION_API_KEY=test-key`: `wk1-` + base64url of `http://localhost:8080 test-key`.

## Worktrees

Parallel work goes in git worktrees under `.claude/worktrees/` (gitignored):

```bash
git worktree add .claude/worktrees/<name> -b <branch> origin/main
git worktree remove .claude/worktrees/<name>
```

A new worktree has only tracked files: run `npm ci` in `frontend/` and install the cloud requirements into its own venv. To run a second service at the same time, use another `--port`; the Vite dev server's port is 5173 for every worktree and proxies to 8080.

## Architecture

Two deployed parts, the service image (website + API) and the Terraform-managed GCP topology. The HTTP contract is `.github/extraction-service-contract.md` (access code `wk1-…` = base URL + per-install token; `GET /whoami`; multipart `POST /extract`; relay endpoints under `/api/sessions`). Keep the frontend and the service in sync with it.

- **`cloud/service.py`** — FastAPI app. Tokens are per install: `load_tokens()` reads `TOKENS_FILE` (`<name> <token>` lines; a lone bare token = install `default`) with a 60 s cache, falling back to `EXTRACTION_API_KEY` when the file is missing (local dev/tests). The `guard_extract` middleware runs *before* any multipart body is parsed: for `/extract`, `/whoami` and `POST /api/sessions` it does bearer auth with the install token (`ALLOW_UNAUTHENTICATED=true` for local only) and sets `request.state.install`; for phone uploads (`POST /api/sessions/{id}/scans`) it checks the phone secret (`session_auth`, in the thread pool) and sets `request.state.session`; then the declared body size and the per-install rate limit (per IP only when unauthenticated). All session-secret calls are authenticated there (endpoints read `request.state.session`), and each session has `RELAY_CALLS_PER_MINUTE`. Logs are JSON lines (`JsonLogFormatter`, Cloud Run's `jsonPayload`). `security_headers` gives every response an `X-Request-ID` (from `X-Cloud-Trace-Context` when present). `run_extraction` logs exactly one `event=extraction` record per model call (request id, settings, tokens, `finish_reason`, `outcome`, the model's answer up to 4000 chars; never images); provider and parsing code add to it with `note(...)` through a context variable instead of logging themselves. `run_extraction` is shared by `/extract` and phone uploads; both accept the `image` field 1–`MAX_PAGES` (6) times as consecutive pages, read together in one provider call (`call_provider` takes a list of `(bytes, content_type)`, the prompt says how many pages there are), with the provider timeout growing per page (`provider_timeout_ms`) and each extra page counted against the rate limit. The scan stores `pages`. `build_prompt(card_type, language_pair, pages)` picks the prompt (per-language extras in `LANGUAGE_RULES`; `pair_names` validates pairs against `LANGUAGE_PAIRS`); the model answers JSON cards with named sides (`card_keys`, schema `card_schema`, enforced for Gemini) and `model_output_to_tsv` turns them into the contract's TSV via `sanitize_tsv` (header `<Translation><TAB><Learned>`, cells ≤ 300), salvaging truncated JSON and accepting a plain-TSV answer. Gemini calls send no temperature, plus `THINKING_LEVEL` (default `medium`) and `MEDIA_RESOLUTION` (default `high`), both Terraform variables. Provider is config, not code: `MODEL_PROVIDER` = `vertex` | `gemini` | `openai` (OpenAI-compatible endpoint via `MODEL_BASE_URL`/`MODEL_API_KEY`), model via `EXTRACTION_MODEL`. Endpoints that make blocking calls (provider, Firestore) are plain `def` so they run in the thread pool; keep them that way. The catch-all `GET /{path}` serves `FRONTEND_DIST` (`static/` in the image, else `../frontend/dist`) with an SPA fallback; `security_headers` adds a CSP whose `connect-src` allows only `'self'` and `http://127.0.0.1:8765`, and `Referrer-Policy: no-referrer`.
- **`cloud/relay.py`** — pairing sessions and pending scans. `MemoryStore` (tests, local) or `FirestoreStore` (`RELAY_STORE=firestore` on Cloud Run): `sessions/{id}` and `sessions/{id}/scans/{scan_id}`. Secrets (`pc`, `phone`) are never stored: `session_secret` derives them as HMACs of the session id and role under `RELAY_SIGNING_KEY` (Secret Manager; a random per-process key locally, 503 on Cloud Run without it), and `authenticate` checks them *before* reading the store, so wrong secrets cost no reads. It also rejects sessions whose install is no longer in the token file, so `installs.sh remove` ends its pairings. Only TSV is stored, never images. Expiry (`expires_at`, scans 24 h, sessions 30 days after last use) is filtered on read and enforced by Firestore TTL policies. `touch` writes `pc_seen_at`/`phone_seen_at` at most every 30 s, so polls stay reads. `create_session` keeps at most `MAX_SESSIONS_PER_INSTALL` (5) live sessions per install, ending the least recently used.
- **`frontend/src/PcApp.tsx`** — the PC tab. Setup (access code → `/whoami` → `POST /api/sessions`; stored in localStorage via `cloud.ts`; codes for another origin are refused outside dev), AnkiConnect permission (`requestPermission`, which makes Anki ask the user once; optional API key), the pairing QR code, the inbox (polls `GET …/scans` every 3 s while visible and on focus, stores each scan as a batch, then `DELETE`s it), the review, and "scan a photo on this PC" (direct `/extract`). Anki can change under an open page: it re-reads decks every 5 s and on focus, never silently switches to another deck when the chosen one disappears, and rechecks the open batch's duplicate flags on focus.
- **`frontend/src/PhoneApp.tsx`** — `/phone`. Takes the pairing from the URL fragment (`#<session_id>.<phone_secret>`, then removed from the address bar), stores it, uploads photos, and shows whether the PC tab was seen recently.
- **`frontend/src/batches.ts`** — review batches in IndexedDB (`IndexedDbBatchStore`; `MemoryBatchStore` for tests), pruned after 30 days. Both stores pass what they read through `upgradeBatch` (older entries had `german`/`other`; old `qa` batches are closed). `createBatch` is idempotent per scan id and refuses scans of unknown card types or pairs with a `CardError`. `confirmBatch` is retry-safe and serialized by `withLock` (Web Locks, across tabs): each entry id is written to the `WortkartenID` field of the `Wortkarten Language` note type (`ensureNoteModel`), `findManagedNotes` reconciles already-added notes in one query before re-checking duplicates and calling `addNotes`; rows that turn out to be duplicates are skipped per row (`status: "duplicate"`). A failed `addNotes` marks the batch `uncertain` and leaves the rows selectable. After adding, it calls AnkiConnect `sync` (best effort; the result is returned as `sync`).
- **`frontend/src/anki.ts`** — AnkiConnect client and Anki logic. Duplicates are the site's job: `findDuplicates` compares normalized *pairs*, and `addNotes` deliberately uses `allowDuplicate: true`, because Anki's own check compares only the first field and would reject homonyms. Notes of other types (including the older `Wortkarten Vocabulary` with `German`/`English`/`French`) match when both strings are in any of their fields. Escape user values in Anki search queries with `ankiQuote`. Requests use a `text/plain` body, so there is no CORS preflight.
- **`frontend/src/cards.ts`** — languages and pairs (`Pair`, `isPair`, `pairNames`), card types, `NOTE_MODEL` (`Wortkarten Language`: `Word`, `Translation`, `Language`, `TranslationLanguage`, `WortkartenID`; two cards), `cardColumns` (TSV header translation then learned language), `MAX_CELL_CHARS` (300, counted in code points like Python), `parseTsv` (rows as `[translation, word]`), `normalize` (also ignores Russian stress marks). Entries hold `translation`/`word`.
- **`frontend/src/ui.tsx`** — shared UI. `usePhotos`/`PhotoPicker`: up to 6 page photos in reading order (add, remove, reorder, retake one), sent as one request; the batch keeps `pages`. `LanguagePicker`/`useSelection`: language first, then the page kinds that language offers (`LANGUAGES[].pageTypes`, `PAGE_TYPES`), plus the translation language; `resolveSelection` handles stored, outdated and impossible (English→English) choices.
- **`frontend/src/photo.ts`** — `addPages`/`movePage` for the page list. `preparePhoto` runs before each upload: applies EXIF orientation, scales to a 3072 px long edge, re-encodes as JPEG (drops EXIF/GPS), and returns a dark/blurry/small warning shown with a Retake button. Falls back to the original file if the browser can't decode it.
- **`infra/`** — Terraform owns all GCP topology and Cloud Run env vars/secrets (`variables.tf`: `model_provider`, `extraction_model`, `vertex_location`, `firestore_location`, …). `firestore.tf` holds the relay database (`eur3` by default) and its TTL policies. `vertex_location` defaults to `global`, which is **not** EU-pinned; keep the docs honest about that. `infra/bootstrap/` is applied locally (local state) and owns Workload Identity plus two CI identities: `wortkarten-deploy` (main branch only, the roles the main module needs) and the read-only `wortkarten-plan` (PR plans, `-lock=false`). Terraform ignores the image; `deploy-cloud.yml` only swaps the image. So env var / secret changes go in `infra/cloudrun.tf`, not the deploy workflow. The `extraction-api-key` secret is mounted as a file at `/secrets/tokens` (`latest`) so `cloud/installs.sh` changes apply without a redeploy.

## CI/CD

- `ci.yml`: frontend tests and build, cloud pytest, docker-builds `cloud/Dockerfile` from the repo root.
- Push to `main` touching `cloud/**` or `frontend/**` → `deploy-cloud.yml` (runs the frontend and cloud tests first); touching `infra/**` → `infra-apply.yml`; PRs run `infra-plan.yml`.
