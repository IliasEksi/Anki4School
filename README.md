# Wortkarten

Wortkarten is a PC bridge with a phone-friendly web interface. The PC receives a workbook photo from a phone on the same network, sends it in one multimodal request to the configured hosted extraction service, checks the chosen Anki deck for likely duplicates, and adds only confirmed new notes through AnkiConnect. Each new note creates both German↔English or German↔French cards. Existing notes are never modified or deleted.

## End-user folder

The intended download is a folder containing:

- `wortkarten-bridge.exe` on Windows, or `wortkarten-bridge` on Linux.
- A visible `.env` file beside the executable.

Double-click the executable. Its terminal prints Anki/extraction readiness and the local and network URLs. Open a printed `http://...:8000` address on the PC or phone. The executable serves both the API and embedded frontend; no browser-hosting service, Python, Node.js, or OCR installation is required. The terminal must remain open while using the app.

The `.env` is read directly from beside the executable. It is not copied into a per-user config directory. In the source tree, start the bridge from `backend/`; it reads `backend/.env` if present. The CI release workflow packages the executable and `.env` template together for Windows x64 and Linux x64. Release binaries are not currently code-signed.

### LAN security warning

By default, the packaged `.env` listens on the PC's network interfaces without a sign-in, as requested for the simple phone workflow. **Any device that can reach the bridge can call its API, including attempting to add cards to Anki.** Use only a trusted private Wi-Fi network or phone hotspot, keep the host firewall enabled/scoped to that network, and never port-forward the bridge to the internet. AnkiConnect itself remains on the PC loopback address and is never exposed to the LAN.

## Required services

- Anki Desktop must be installed and running on the PC.
- Install AnkiConnect in Anki Desktop via **Tools → Add-ons → Get Add-ons**, code `2055492159`, then restart Anki. The bridge uses `http://127.0.0.1:8765` locally.
- Configure `EXTRACTION_API_URL` in the adjacent `.env` to the hosted multimodal image-to-TSV service, plus `EXTRACTION_API_KEY` with the bearer token that service requires. A reference implementation of the service lives in [`cloud/`](cloud/) and deploys to Google Cloud Run (see [cloud/README.md](cloud/README.md)). Its model-provider credentials stay server-side (Cloud Run service account or Secret Manager), never in the phone app or bridge.

The extraction endpoint must accept `multipart/form-data` fields `image`, `language_pair` (`en-de` or `fr-de`), and `format=tsv`, send `Authorization: Bearer $EXTRACTION_API_KEY`, and return JSON with a UTF-8 `tsv` string. See [extraction-service-contract.md](.github/extraction-service-contract.md). The user must explicitly consent before the photo is sent to that configured service. Review its provider, retention, privacy, and cost terms before use.

## Cloud extraction service (Google Cloud Run)

The local bridge handles AnkiConnect on the PC loopback; all LLM calls happen in the cloud service. Deploy it once per operator:

1. Follow the one-time Terraform runbook in [infra/README.md](infra/README.md): bootstrap Workload Identity from `infra/bootstrap/`, seed the `extraction-api-key` secret, and set the GitHub repo variables/secrets it prints.
2. Push to `main` (or run the **Deploy cloud service** workflow manually) — it builds `cloud/`, pushes the image, and points the Terraform-managed Cloud Run service at it (`EXTRACTION_API_KEY` is mounted from Secret Manager).
3. Put the printed service URL in the bridge `.env` as `EXTRACTION_API_URL` and the secret value as `EXTRACTION_API_KEY`.

## Configure the visible `.env`

The distributed template defaults to `WORTKARTEN_BIND=0.0.0.0` and `PORT=8000` so the phone can connect. Set `EXTRACTION_API_URL` and `EXTRACTION_API_KEY` to the deployed hosted service. Use this open bridge only on a trusted private network. Never put the model-provider key in this file or the phone app.

In phone-hotspot mode, turn on the hotspot, connect the PC to it, double-click the bridge, then open the phone-facing URL printed in the terminal. On ordinary Wi-Fi, connect both devices to the same private Wi-Fi and use the printed PC network URL. If the phone cannot connect, check the PC address, host firewall, and hotspot client-isolation setting. The bridge attempts to print detected private IPv4 addresses, but network hardware/firewall behavior varies.

## Development and tests

The production frontend is built and embedded into the bridge. For source development, use Python 3.11+ and Node.js 20.19+ or 22.12+:

- Backend dependencies: `backend/requirements-dev.txt`
- Frontend dependencies/build: `frontend/package.json`
- Backend tests: from `backend/`, `.venv/bin/python -m pytest`
- Frontend production build: from `frontend/`, `npm run build`
- Standalone build: build the frontend, install `backend/requirements-build.txt`, then run PyInstaller with `backend/wortkarten.spec` from `backend/`.

The standalone build is platform-specific: build on Windows for Windows and Linux for Linux. CI builds both targets and attaches `.env` alongside each binary on a version tag.

## Workflow and privacy

1. Scan/select a page and choose English↔German or French↔German and a live Anki deck.
2. Explicitly consent to send the photo to the hosted model for extraction.
3. Review/correct the TSV-derived terms. Likely duplicate pairs are flagged and skipped by default.
4. Confirm adding selected new notes. The bridge rechecks duplicates before calling AnkiConnect. Anki schedules the new cards normally; existing review schedules remain unchanged.

The bridge processes image bytes in memory and does not intentionally store or log them. It stores extracted vocabulary and minimal batch/Anki note IDs for retry handling. The hosted model service receives the image, so cloud retention and cost are controlled by that service, not by this local bridge.
