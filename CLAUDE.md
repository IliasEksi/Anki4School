# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Wortkarten: a PC "bridge" (FastAPI + embedded React UI) that a phone on the same LAN uses to photograph a workbook page. The bridge forwards the photo to a hosted extraction service (Cloud Run, in `cloud/`) which uses a multimodal LLM to return German↔English/French vocabulary as TSV. The bridge then flags duplicates against an Anki deck and adds confirmed new notes via AnkiConnect (`127.0.0.1:8765`). Existing Anki notes are never modified or deleted.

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
cd backend && python run_bridge.py                               # run bridge (reads backend/.env)

# Cloud extraction service
python -m pip install -r cloud/requirements-dev.txt
cd cloud && EXTRACTION_API_KEY=test-key python -m pytest
cd cloud && PORT=8080 EXTRACTION_API_KEY=test-key GEMINI_API_KEY=<key> uvicorn service:app --port 8080
cd cloud && ./smoke.sh <service-url> <api-key> page.jpg          # end-to-end check against a deployed service

# Standalone executable (platform-specific; frontend must be built first)
cd backend && pip install -r requirements-build.txt && pyinstaller wortkarten.spec

# Infra
cd infra && terraform fmt -check && terraform plan -var project_id=... -var state_bucket=...
```

## Architecture

Three independently deployed parts, linked by the HTTP contract in `.github/extraction-service-contract.md` (multipart `image`/`language_pair`/`format=tsv` + bearer token → `{"tsv": ...}`). Keep bridge and cloud service in sync with that contract when changing either side.

- **`backend/app/main.py`** — the whole bridge in one module. Config is read from `.env` beside the executable when frozen (PyInstaller, `sys.frozen`), else `backend/.env`; module-level constants (`EXTRACTION_URL`, `DB_PATH`, `DATA_DIR`, …) are what tests monkeypatch. Default bind is `0.0.0.0` when frozen, `127.0.0.1` from source. Flow:
  1. `POST /api/scans` → `extract_tsv` (calls cloud; HTTPS required except localhost) → `parse_tsv` → `find_duplicates` → rows stored in SQLite (`bridge_batches`/`bridge_entries`) as a preview batch.
  2. `PUT /api/batches/{id}/entries/{id}` edits preview rows; `POST /api/batches/{id}/confirm` adds selected notes.
  3. Confirm is idempotent/retry-safe and serialized by `_confirm_lock`: each entry id is written to the `WortkartenID` field of the custom note type `Wortkarten Vocabulary` (`ensure_note_model`), and `find_managed_notes` reconciles already-added notes in one query before re-checking duplicates and calling `addNotes`. Rows that turn out to be duplicates are skipped per row (`status: "duplicate"`), not by failing the batch. `anki_note_mappings` records entry→note.
  - Duplicates are the bridge's job: `find_duplicates` compares normalized *pairs*, and `addNotes` deliberately uses `allowDuplicate: True`, because Anki's own check compares only the first field (`German`) and would reject homonyms and the same word in en-de and fr-de.
  - Escape user values in Anki search queries with `anki_quote`.
  - Middleware: `ScanBodyLimit` (12 MiB image cap, keeps multipart in memory — images must never touch disk or logs) and `CrossSiteGuard`, which (a) rejects any `Host` that is not loopback, a private IP, `localhost`, `*.local` or the machine name (DNS-rebinding guard; tests use `base_url="http://127.0.0.1"`) and (b) rejects cross-origin mutating `/api/` requests. The LAN API has no auth by design.
  - Endpoints that make blocking calls (AnkiConnect, extraction) are plain `def` so they run in the thread pool; keep them that way. The same applies to `extract` in `cloud/service.py`.
  - Serves `frontend/dist` (or `_MEIPASS/frontend/dist` when frozen) at `/` and `/assets`.
- **`backend/run_bridge.py`** — entrypoint for the exe: prints readiness/LAN URLs, then runs uvicorn.
- **`frontend/src/BridgeApp.tsx`** — single-component React UI talking to the bridge's `/api/*`.
- **`cloud/service.py`** — stateless FastAPI extraction service. The `guard_extract` middleware enforces bearer auth (`EXTRACTION_API_KEY`, or `ALLOW_UNAUTHENTICATED=true` for local only), the declared body size and the per-IP rate limit (last `X-Forwarded-For` entry) *before* the multipart body is parsed. `sanitize_tsv` cleans model output. Provider is config, not code: `MODEL_PROVIDER` = `vertex` | `gemini` | `openai` (OpenAI-compatible endpoint via `MODEL_BASE_URL`/`MODEL_API_KEY`), model via `EXTRACTION_MODEL`.
- **`infra/`** — Terraform owns all GCP topology and Cloud Run env vars/secrets (`variables.tf`: `model_provider`, `extraction_model`, `vertex_location`, …). `vertex_location` defaults to `global`, which is **not** EU-pinned; keep the docs honest about that. `infra/bootstrap/` is applied locally (local state) and owns Workload Identity plus two CI identities: `wortkarten-deploy` (main branch only, the roles the main module needs) and the read-only `wortkarten-plan` (PR plans, `-lock=false`). Terraform ignores the image; `deploy-cloud.yml` only swaps the image. So env var / secret changes go in `infra/cloudrun.tf`, not the deploy workflow.

## CI/CD

- `ci.yml`: builds frontend, runs backend and cloud pytest, docker-builds `cloud/`.
- Push to `main` touching `cloud/**` → `deploy-cloud.yml` (runs the cloud tests first); touching `infra/**` → `infra-apply.yml`; PRs run `infra-plan.yml`.
- Tag `v*` → `release.yml` builds Windows/Linux executables and ships each with `backend/.env.example` renamed to `.env`.
