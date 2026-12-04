# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Wortkarten: a PC "bridge" (FastAPI + embedded React UI) that a phone on the same LAN uses to photograph a page. The bridge forwards the photo to a hosted extraction service (Cloud Run, in `cloud/`) which uses a multimodal LLM to return two-column TSV for one of two card types: `vocabulary` (German↔English/French word pairs from a vocabulary list) or `qa` (question → answer cards from an ordinary textbook page on any subject, in the page's language). The bridge then flags duplicates against an Anki deck and adds confirmed new notes via AnkiConnect (`127.0.0.1:8765`). Existing Anki notes are never modified or deleted.

## Commands

Python 3.11+ (CI uses 3.12), Node 20.19+/22.12+. On Windows, venv binaries are under `.venv/Scripts/` instead of `.venv/bin/`.

```bash
# Frontend (build before backend tests — CI does this, the bridge serves frontend/dist)
cd frontend && npm ci && npm run build      # build = tsc --noEmit && vite build
cd frontend && npm run dev                  # Vite dev server on 127.0.0.1:5173 (CORS allowed by bridge)

# Backend bridge
cd backend && python -m pip install -r requirements-dev.txt
cd backend && python -m pytest                                   # all tests
cd backend && python -m pytest tests/test_api.py::test_name      # single test
WORTKARTEN_HOME=/tmp/wk python run_bridge.py                     # from backend/: run bridge with throwaway settings

# Cloud extraction service
python -m pip install -r cloud/requirements-dev.txt
cd cloud && EXTRACTION_API_KEY=test-key python -m pytest
cd cloud && PORT=8080 EXTRACTION_API_KEY=test-key GEMINI_API_KEY=<key> uvicorn service:app --port 8080
cd cloud && ./smoke.sh <service-url> <install-token> page.jpg    # end-to-end check against a deployed service
PROJECT=<gcp-project> cloud/installs.sh add|remove|list [name]   # per-install tokens / access codes

# Standalone executable (platform-specific; frontend must be built first)
cd backend && pip install -r requirements-build.txt && pyinstaller wortkarten.spec

# Infra
cd infra && terraform fmt -check && terraform plan -var project_id=... -var state_bucket=...
```

## Worktrees

Parallel work goes in git worktrees under `.claude/worktrees/` (gitignored):

```bash
git worktree add .claude/worktrees/<name> -b <branch> origin/main
git worktree remove .claude/worktrees/<name>
```

A new worktree has only tracked files: create its own `backend/.venv`, run `npm ci && npm run build` in `frontend/`, then install the backend requirements. To run a second bridge at the same time, set `PORT` and a separate `WORTKARTEN_HOME`; the Anki collection is still shared. The Vite dev server's port is 5173 for every worktree.

## Architecture

Three independently deployed parts, linked by the HTTP contract in `.github/extraction-service-contract.md` (access code `wk1-…` = base URL + per-install token; `GET /whoami`; multipart `POST /extract` with `card_type` (default `vocabulary`) → `{"tsv": ...}`). Keep bridge and cloud service in sync with that contract when changing either side.

- **`backend/app/config.py`** — all bridge settings; there is no `.env`. Non-secret settings (`extraction_url`, `install_name`, `lan_access`, `token_storage`) go in `settings.json` in the platformdirs user folder; the token goes in the OS keyring (`keyring`, service `wortkarten`), falling back to a 0600 `token` file. `WORTKARTEN_HOME` redirects everything to one folder and forces the file store. Tests use it (autouse fixture in `backend/tests/test_api.py`) so they never touch the real keychain. Settings are cached in memory; call `config.reset_cache()` after changing `WORTKARTEN_HOME`.
- **`backend/app/main.py`** — the bridge's API in one module. It reads the URL and token from `config` on every extraction, so setup changes apply without a restart. `PUT /api/settings` (access code, phone access) is **loopback-client only**; `GET /api/settings` and `/api/status` never return the token. The bridge always listens on `0.0.0.0`; `CrossSiteGuard` returns 403 to non-loopback clients while `lan_access` is off (the default from source; packaged builds default to on). Tests' default client is `("127.0.0.1", 50000)`. Flow:
  1. `POST /api/scans` → `extract_tsv` (calls cloud; HTTPS required except localhost) → `parse_tsv` → `find_duplicates` → rows stored in SQLite (`bridge_batches`/`bridge_entries`) as a preview batch.
  - Card types: `card_columns` gives the TSV header (`German`/`English|French`, or `Front`/`Back` for `qa`) and `MAX_CELL_CHARS` the cell limit (300 / 500). `NOTE_MODELS` holds the two Anki note types (`Wortkarten Vocabulary`, two cards; `Wortkarten Q&A`, one card); both have a `WortkartenID` field. `bridge_batches.card_type` was added by an in-place migration in `initialize_database`; for `qa` batches `language_pair` is `''` and the entry columns/API fields `german`/`other` hold question/answer.
  2. `PUT /api/batches/{id}/entries/{id}` edits preview rows; `POST /api/batches/{id}/confirm` adds selected notes.
  3. Confirm is idempotent/retry-safe and serialized by `_confirm_lock`: each entry id is written to the `WortkartenID` field of the batch's custom note type (`ensure_note_model(card_type)`), and `find_managed_notes` reconciles already-added notes in one query before re-checking duplicates and calling `addNotes`. Rows that turn out to be duplicates are skipped per row (`status: "duplicate"`), not by failing the batch. `anki_note_mappings` records entry→note.
  - After a confirm that added notes, the bridge calls AnkiConnect `sync` (best effort; the result is in the response's `sync`, a failure never fails the confirm).
  - Anki can change under an open page: the UI re-reads `/api/status` + `/api/decks` on focus and every 5 s, never silently switches to another deck when the chosen one disappears, and on focus calls `POST /api/batches/{id}/recheck` (deck still exists? duplicate flags of pending rows, both ways).
  - Duplicates are the bridge's job: `find_duplicates` compares normalized *pairs*, and `addNotes` deliberately uses `allowDuplicate: True`, because Anki's own check compares only the first field (`German`) and would reject homonyms and the same word in en-de and fr-de.
  - Escape user values in Anki search queries with `anki_quote`.
  - Middleware: `ScanBodyLimit` (12 MiB image cap, keeps multipart in memory — images must never touch disk or logs) and `CrossSiteGuard`, which (a) rejects any `Host` that is not loopback, a private IP, `localhost`, `*.local` or the machine name (DNS-rebinding guard; tests use `base_url="http://127.0.0.1"`) and (b) rejects cross-origin mutating `/api/` requests. The LAN API has no auth by design.
  - Endpoints that make blocking calls (AnkiConnect, extraction) are plain `def` so they run in the thread pool; keep them that way. The same applies to `extract` in `cloud/service.py`.
  - Serves `frontend/dist` (or `_MEIPASS/frontend/dist` when frozen) at `/` and `/assets`.
- **`backend/run_bridge.py`** — entrypoint for the exe: prints readiness/LAN URLs, opens the setup page in the browser when not configured, then runs uvicorn.
- **`frontend/src/photo.ts`** — `preparePhoto` runs on the phone before upload: applies EXIF orientation, scales to a 3072 px long edge, re-encodes as JPEG (drops EXIF/GPS), and returns a dark/blurry/small warning the scan screen shows with a Retake button. Falls back to the original file if the browser can't decode it.
- **`frontend/src/BridgeApp.tsx`** — React UI talking to the bridge's `/api/*`. `SetupCard` (first-run setup and the settings opened by the gear icon) is shown only when the page is opened on the PC (`ON_PC`); phones see "Finish setup on the PC".
- **`cloud/service.py`** — stateless FastAPI extraction service. Tokens are per install: `load_tokens()` reads `TOKENS_FILE` (`<name> <token>` lines; a lone bare token = install `default`) with a 60 s cache, falling back to `EXTRACTION_API_KEY` when the file is missing (local dev/tests). The `guard_extract` middleware does bearer auth (`ALLOW_UNAUTHENTICATED=true` for local only) and sets `request.state.install`, then checks the declared body size and the per-install rate limit (per IP only when unauthenticated), all *before* the multipart body is parsed. `/whoami` uses the same auth. `build_prompt(card_type, language_pair)` picks the prompt; the model answers JSON cards with named sides (`card_keys`, schema `card_schema`, enforced for Gemini) and `model_output_to_tsv` turns them into the contract's TSV via `sanitize_tsv` (card type's header and cell limit), salvaging truncated JSON and accepting a plain-TSV answer. Gemini calls send no temperature, plus `THINKING_LEVEL` (default `medium`) and `MEDIA_RESOLUTION` (default `high`), both Terraform variables. Provider is config, not code: `MODEL_PROVIDER` = `vertex` | `gemini` | `openai` (OpenAI-compatible endpoint via `MODEL_BASE_URL`/`MODEL_API_KEY`), model via `EXTRACTION_MODEL`.
- **`infra/`** — Terraform owns all GCP topology and Cloud Run env vars/secrets (`variables.tf`: `model_provider`, `extraction_model`, `vertex_location`, …). `vertex_location` defaults to `global`, which is **not** EU-pinned; keep the docs honest about that. `infra/bootstrap/` is applied locally (local state) and owns Workload Identity plus two CI identities: `wortkarten-deploy` (main branch only, the roles the main module needs) and the read-only `wortkarten-plan` (PR plans, `-lock=false`). Terraform ignores the image; `deploy-cloud.yml` only swaps the image. So env var / secret changes go in `infra/cloudrun.tf`, not the deploy workflow. The `extraction-api-key` secret is mounted as a file at `/secrets/tokens` (`latest`) so `cloud/installs.sh` changes apply without a redeploy.

## CI/CD

- `ci.yml`: builds frontend, runs backend and cloud pytest, docker-builds `cloud/`.
- Push to `main` touching `cloud/**` → `deploy-cloud.yml` (runs the cloud tests first); touching `infra/**` → `infra-apply.yml`; PRs run `infra-plan.yml`.
- Tag `v*` → `release.yml` builds the Windows/Linux executables and attaches them to one release (no config file ships). `wortkarten.spec` must keep bundling `keyring.backends` and keyring's metadata, or the exe silently falls back to the token file.
