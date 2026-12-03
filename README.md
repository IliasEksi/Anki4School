# Wortkarten

Wortkarten is a PC bridge with a phone-friendly web interface. The PC receives a page photo from a phone on the same network, sends it in one multimodal request to the configured hosted extraction service, checks the chosen Anki deck for likely duplicates, and adds only confirmed new notes through AnkiConnect. Existing notes are never modified or deleted.

Two kinds of page work:

- **Vocabulary list**: German↔English or German↔French word pairs. Each note (type `Wortkarten Vocabulary`) creates cards in both directions.
- **Textbook page** (any subject): question → answer cards about the page's key facts, written in the page's own language. Each note (type `Wortkarten Q&A`, fields `Front`/`Back`) creates one card.

## Download and first run

The download is a single file: `wortkarten-bridge.exe` on Windows, or `wortkarten-bridge` on Linux. CI builds both from version tags. Release binaries are not currently code-signed.

1. Double-click the executable. A terminal opens and shows whether Anki is reachable and which addresses to use. Keep it open while using the app.
2. On first run the bridge opens its setup page in the PC's browser (`http://127.0.0.1:8000`). Paste the **access code** you were given by your operator (it starts with `wk1-`) and save. The page confirms the install name the service knows this PC by.
3. Optionally tick **Let phones on this network connect**, then open one of the network addresses shown on the page or in the terminal on your phone.

There is no file to edit. Settings live in the user's folders (`%LOCALAPPDATA%\Wortkarten` on Windows; `~/.config/Wortkarten` and `~/.local/share/Wortkarten` on Linux) and the access code in the system credential store (Windows Credential Manager, or Secret Service on Linux; a private file in the config folder if neither is available). The setup page, reachable again via the gear icon on the PC, replaces or changes them. A `.env` file from older versions is ignored.

### Phone access and LAN security

Phone access has no sign-in, as intended for the simple phone workflow. **While it is on, any device that can reach the PC can call the bridge, including attempting to add cards to Anki.** Turn it on only on a trusted private Wi-Fi or your own phone hotspot, keep the host firewall enabled and scoped to that network, and never port-forward the bridge to the internet. Settings, including phone access itself, can only be changed on the PC. AnkiConnect remains on the PC loopback address and is never exposed to the LAN.

In phone-hotspot mode, turn on the hotspot, connect the PC to it, start the bridge, then open the address shown. On ordinary Wi-Fi, connect both devices to the same private Wi-Fi. If the phone cannot connect, check the PC address, the host firewall, and the hotspot's client-isolation setting.

## Required services

- Anki Desktop must be installed and running on the PC.
- Install AnkiConnect in Anki Desktop via **Tools → Add-ons → Get Add-ons**, code `2055492159`, then restart Anki. The bridge uses `http://127.0.0.1:8765` locally.
- An access code for a hosted multimodal image-to-TSV extraction service. A reference implementation lives in [`cloud/`](cloud/) and deploys to Google Cloud Run (see [cloud/README.md](cloud/README.md)). Model-provider credentials stay server-side, never in the phone app or bridge.

The service contract is described in [extraction-service-contract.md](.github/extraction-service-contract.md). The user must explicitly consent before each photo is sent to the service. Review its provider, retention, privacy, and cost terms before use.

## Operators: cloud extraction service and access codes

The bridge handles AnkiConnect on the PC loopback; all LLM calls happen in the cloud service. Deploy it once:

1. Follow the one-time Terraform runbook in [infra/README.md](infra/README.md): bootstrap Workload Identity from `infra/bootstrap/`, seed the `extraction-api-key` secret, and set the GitHub repo variables/secrets it prints.
2. Push to `main` (or run the **Deploy cloud service** workflow manually). It builds `cloud/`, pushes the image, and points the Terraform-managed Cloud Run service at it.
3. Issue one access code per install with `PROJECT=<project> cloud/installs.sh add <install-name>` and hand it to that user. `installs.sh remove <install-name>` revokes it within about a minute without affecting other installs; `installs.sh list` shows the install names.

## Development and tests

The production frontend is built and embedded into the bridge. For source development, use Python 3.11+ and Node.js 20.19+ or 22.12+:

- Backend dependencies: `backend/requirements-dev.txt`
- Frontend dependencies/build: `frontend/package.json`
- Backend tests: from `backend/`, `.venv/bin/python -m pytest`
- Frontend production build: from `frontend/`, `npm run build`
- Run the bridge from source: from `backend/`, `python run_bridge.py`. Set `WORTKARTEN_HOME` to a scratch folder to keep settings, data, and the access code there (in a file) instead of your real user folders and credential store.
- Standalone build: build the frontend, install `backend/requirements-build.txt`, then run PyInstaller with `backend/wortkarten.spec` from `backend/`.

The standalone build is platform-specific: build on Windows for Windows and Linux for Linux. CI builds both targets on a version tag.

## Workflow and privacy

1. Scan/select a page, say whether it is a vocabulary list (then pick English↔German or French↔German) or a textbook page, and choose a live Anki deck.
2. Explicitly consent to send the photo to the hosted model for extraction.
3. Review/correct the extracted cards. Likely duplicates (the same pair, or the same question and answer) are flagged and skipped by default. A rescan that words a question differently is not caught.
4. Confirm adding selected new notes. The bridge rechecks duplicates before calling AnkiConnect. Anki schedules the new cards normally; existing review schedules remain unchanged.

The bridge processes image bytes in memory and does not intentionally store or log them. It stores the extracted cards and minimal batch/Anki note IDs for retry handling (in the user's data folder, pruned after 30 days). The hosted model service receives the image, so cloud retention and cost are controlled by that service, not by this local bridge.
