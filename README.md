# Wortkarten

Wortkarten turns photos of school pages into Anki cards. It's a website, and there is nothing to install besides Anki:

- **On the PC**, open the Wortkarten website in Chrome, Edge or Firefox. That tab is the link to Anki: it talks to AnkiConnect on the same PC, shows the cards for review, flags likely duplicates in the chosen deck, and adds only the cards you confirm. Existing notes are never modified or deleted.
- **On the phone**, open the pairing link shown on the PC (a QR code) once. After that the phone photographs pages and sends them to the cloud service, which reads them with a multimodal model. The cards then appear in the PC tab. The phone and the PC never connect to each other directly, so it works on any network, mobile data included.

Choose the language you learn (English, French, Russian, German, Spanish, Italian, Portuguese, Dutch or Polish) and the language its words are translated into (German or English), then photograph pages of your course material. The model works out what each page is:

- **Word list with translations**: the pairs are copied as printed (and translated when the list uses another language than the one you chose).
- **Word list without translations** (for example with blank lines to fill in): every entry becomes a card, and the model writes the translations. The review says so, so you can check them.
- **Textbook page**: a reading text, a dialogue, exercises. The model picks the words you need to understand the page and do its exercises, in dictionary form, and skips the book's recurring instruction words (exercise, read, listen…) and names.

Grammar goes on the side of the language you learn (articles of French, German, Spanish, Italian, Portuguese and Dutch nouns; Russian and Polish aspect pairs); the translation side is the plain meaning. A page in another language than the one chosen is refused with a message naming the language found.

Optionally add an **instruction** for a scan, such as `only the nouns`, `only the words in the blue box` or `add the plural`. The last five instructions are offered as one-tap buttons; the field starts empty for every scan.

Each note (type `Wortkarten Language`) creates two cards: *recall* (the word, with its example sentence and audio, asks for the translation) and *production* (the translation and the translated sentence ask for the word, answered with its gender, grammar and sentence). Nouns are coloured by gender where the language has it (m. blue, f. red, n. green), and the cards follow Anki's night mode. Fields: `Word`, `Translation`, `Language`, `TranslationLanguage`, plus `PartOfSpeech`, `Gender`, `Grammar`, `Example`, `ExampleTranslation`, `WordAudio`, `ExampleAudio`; empty ones are hidden.

A note type made by an earlier version has only the first fields. The PC tab then offers **Update the note type**: it adds the missing fields and the new look (templates you edited yourself are kept). Adding fields is a change Anki can only sync as a whole, so at the next sync Anki asks once whether to upload or download: choose **Upload to AnkiWeb**, after syncing your other devices first. Nothing changes until you click. Notes added by earlier versions (types `Wortkarten Vocabulary` and `Wortkarten Q&A`) stay as they are and still count when duplicates are checked.

## First run

1. Install [Anki Desktop](https://apps.ankiweb.net/) and the AnkiConnect add-on: in Anki, **Tools → Add-ons → Get Add-ons**, code `2055492159`, then restart Anki. Keep Anki open while you use Wortkarten.
2. On the PC, open the Wortkarten address you were given and paste your **access code** (it starts with `wk1-`). It is saved in this browser.
3. Anki asks whether the website may access it: click **Yes**. Chrome and Edge also ask once whether the site may access devices on your local network: allow it. (Safari can't reach Anki from a website.)
4. Point the phone's camera at the QR code on the PC and open the link. The phone stays paired.

Then photograph a page on the phone, choose what's on it, and tap **Send to the PC**. The page appears on the PC for review. If the PC tab is closed, pages wait in the cloud for up to a day. You can also scan a photo on the PC itself.

**Settings** (the gear icon on the PC) replace the access code, pair a phone again (which unpairs the old one), or set an AnkiConnect API key if you protected AnkiConnect with one.

## Privacy

- The user consents before each photo is sent. The service reads the photo in memory to extract the cards and does not store or log it. The model provider receives the image: review its retention and cost terms.
- For troubleshooting, the service logs one record per scan in Cloud Logging (kept 30 days by default): the install name, language, your instruction, the detected page kind, model settings, token counts, the outcome and the model's answer (the card text). Never the photo, only its size.
- The extracted card text is kept in the cloud (Firestore, EU multi-region by default) only until the PC tab collects it, and for at most 24 hours.
- The PC browser keeps reviewed pages (card text and Anki note ids, for safe retries) in its own storage for 30 days.
- The phone's pairing secret is in the link's `#` fragment, which browsers never send to a server. Anyone with that link can send pages to your PC, so don't share it; "Pair a phone again" revokes it.

## Operators: deploying the service and issuing access codes

All parts run in one Cloud Run service ([`cloud/`](cloud/)): the website, the extraction API and the phone→PC relay. The HTTP contract is in [extraction-service-contract.md](.github/extraction-service-contract.md).

1. Follow the one-time Terraform runbook in [infra/README.md](infra/README.md): bootstrap Workload Identity from `infra/bootstrap/`, seed the `extraction-api-key` secret, and set the GitHub repo variables/secrets it prints.
2. Push to `main` (or run the **Deploy cloud service** workflow manually). It builds the website and the service into one image, pushes it, and points the Terraform-managed Cloud Run service at it.
3. Issue one access code per user with `PROJECT=<project> cloud/installs.sh add <install-name>`. `installs.sh remove <install-name>` revokes it, and the sessions paired with it, within about a minute; `installs.sh list` shows the install names.

An access code contains the service address, so it only works on the website of that service.

### Troubleshooting a scan

A failed scan shows `Ref: <id>` in the app. `PROJECT=<project> cloud/logs.sh <id>` prints that scan's record: what was picked, the model's settings, tokens, why it stopped (`finish_reason`), the `outcome` and the model's raw answer. `cloud/logs.sh recent` lists the last scans, one per line, and `cloud/logs.sh failures` only the ones that did not end `ok`. Outcomes: `ok`, `truncated` (hit the output limit; complete cards were kept), `wrong_language` (the page teaches another language than the one picked), `no_cards` (the model found nothing to learn on the page), `no_rows` (cards without both sides), `empty`, `blocked`, `timeout`, `provider_error`, `error`. The record also has the detected `page_kind` and `page_language`.

To check a prompt change, `cloud/eval.py` runs a set of page photos through the service with the real model and checks card counts, the page kind and words that must or must not appear. The cases are kept outside the repo (course pages are copyrighted): see the top of `eval.py` for the case format.

## Development and tests

Python 3.11+ (CI uses 3.12) and Node.js 20.19+ or 22.12+.

```bash
cd frontend && npm ci && npm test && npm run build
cd cloud && python -m pip install -r requirements-dev.txt && EXTRACTION_API_KEY=test-key python -m pytest
```

To run everything locally, start the service with the in-memory relay, then open `http://localhost:8080` on the PC (it serves `frontend/dist`), or use the Vite dev server on `http://127.0.0.1:5173`, which forwards the API to port 8080:

```bash
cd cloud && RELAY_STORE=memory EXTRACTION_API_KEY=test-key GEMINI_API_KEY=<key> uvicorn service:app --port 8080
cd frontend && npm run dev
```

Pair with the access code `wk1-` + base64url of `http://localhost:8080 test-key`. A phone can't open `localhost`, so open the pairing link in a second browser window (with mobile emulation) instead.
