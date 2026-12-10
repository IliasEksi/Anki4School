# Cloud service contract

The hosted service at a base URL `{BASE}` serves the website and the API below. The website on the PC (the "PC tab") and on the phone call the API on the same origin. The PC tab is the only client that talks to Anki (AnkiConnect on `http://127.0.0.1:8765` of the same PC). A reference implementation lives in [`cloud/`](../cloud/). Model-provider credentials stay server-side.

## Access codes

An access code is `wk1-` followed by base64url (no padding) of `<BASE> <token>`, with one space between them. Each install (one user's PC browser) gets its own token, so installs can be revoked one at a time. The PC tab keeps the token in its browser storage and accepts only a code whose `<BASE>` is the site's own origin.

## Checking a code

- `GET {BASE}/whoami` with `Authorization: Bearer <token>`.
- `200` with `{"install": "<install-name>"}` for a valid token; `401` otherwise. The PC tab calls this when a user enters a code and saves the code only if the call succeeds.

## Extraction

- `POST {BASE}/extract`
- Header: `Authorization: Bearer <token>`, the install's token. Requests without a valid token get `401`.
- Fields:
  - `image` (file, required, repeatable): the page photo. Send the field 1 to 6 times for consecutive pages, in reading order: the service reads them together as one document (an entry that continues across a page break becomes one card, no card is repeated) and answers with one TSV. Content type `image/jpeg`, `image/png`, or `image/webp`; each at most 12 MiB. `422` for more than 6 images.
  - `card_type` (string, optional): `auto` (the default when the field is absent): the service works out what the page is (see `page_kind`). `vocabulary` or `textbook` (sent by older clients) only tell the model what the user said the page is. All produce the same word cards. Any other value (including the removed `qa`) is `422`.
  - `instructions` (string, optional): the learner's own instruction for this scan, for example `only the nouns` or `add the plural`. Whitespace is collapsed; at most 300 characters, else `422`. It guides which cards are made and how their sides are written; it cannot change the response format or the language pair. Logged with the scan, never stored with it.
  - `language_pair` (string, required): `<learned>-<translation>`, the language on the page and the language its words are translated into. The learned language is one of `en`, `fr`, `ru`, `de`, `es`, `it`, `pt`, `nl`, `pl`, the translation language `de` or `en`, and the two differ (`ru-de`, `de-en`, `es-en`, …); anything else is `422`.
  - `format` (string, required): must be `tsv`.
- Transport: HTTPS, except for a service on `localhost`, `127.0.0.1` or `::1` (development). Clients wait up to 200 seconds; the reference service gives the model provider 90 seconds plus 15 seconds per extra page, at most 180 seconds.
- The body size (declared `Content-Length` at most 30 MiB for all pages together), the token and the per-install rate limit (`429`) are checked before the upload is read. Every page counts as one request against the rate limit; the extra pages are counted once the upload is read.

### Response

- HTTP `200` with a JSON object: `{"tsv": "<UTF-8 TSV string>", "rows_dropped": <int>, "page_kind": <string|null>, "pages": <int>}`. `pages` (sent when more than one page was read), `rows_dropped` and `page_kind` are optional: consumers must ignore unknown fields, and implementations may omit them.
- `page_kind` is what the model found the page to be: `word_list_translated` (a word list with translations, copied as printed), `word_list` (a word list without translations: the translations were written by the model), `textbook` (any other page of a course book: the model picked the words needed to understand it), or `null` when unknown.
- A page that teaches another language than the learned language of `language_pair` is `422` with a `detail` naming the language found (`This page looks like French, but Russian is picked. …`).
- `tsv` is at most 1 MiB.
- The first row is a header. Header casing is ignored and a leading BOM is tolerated.
  - `<Translation><TAB><Learned>` with the languages' English names (`German`, `English`, `French`, `Russian`, `Spanish`, `Italian`, `Portuguese`, `Dutch`, `Polish`): `German<TAB>English` for `en-de`, `English<TAB>Russian` for `ru-en`. A header naming other languages is rejected by the PC tab. Each following row is `<translation><TAB><word in the learned language>`; cells at most 300 characters.
- Every row is exactly two tab-separated, non-empty cells; rows with any other cell count are rejected.
- The PC tab de-duplicates exact (normalized) pairs within the response before showing the review.

## Relay: phone → PC tab

The phone cannot reach the PC, so pages travel through the service. All relay endpoints answer `401` with a `detail` message for a wrong, expired or swapped secret, or when the session's install token was revoked.

| Call | Auth (`Authorization: Bearer …`) | Result |
|---|---|---|
| `POST /api/sessions` | install token | `{"session_id", "pc_secret", "phone_secret"}`: a new pairing session. |
| `POST /api/sessions/{id}/scans` | phone secret | Multipart `image` (1 to 6 pages), `card_type`, `language_pair`, `instructions` as for `/extract` (no `format`). Extracts the pages and stores the TSV as one pending scan. `{"scan_id", "rows", "rows_dropped", "pages", "page_kind"}`. Size, secret and rate limit are checked before the upload is read; `429` also when 50 scans are already pending. |
| `GET /api/sessions/{id}/scans` | PC secret | `{"scans": [{"id", "tsv", "rows_dropped", "card_type", "language_pair", "pages", "page_kind", "created_at"}], "phone_seen_at"}`: pending scans, oldest first, at most 20. |
| `DELETE /api/sessions/{id}/scans/{scan_id}` | PC secret | `{"ok": true}`. The PC calls it after storing the scan; the service forgets it. |
| `GET /api/sessions/{id}/status` | phone secret | `{"pc_seen_at", "install"}`, so the phone can tell whether the PC tab is open. |

- `session_id` and `scan_id` are 32 lowercase hex characters. The secrets are HMACs of the session id and role under a server key, so the service stores none and rejects a wrong secret without a store read. Changing the key ends every session.
- Limits (`429`): a session gets 120 calls per minute; phone uploads count against the install's rate limit. An install keeps at most 5 sessions: creating a sixth ends the least recently used one (its PC tab pairs again by itself; its phone must scan the new code).
- The PC shows the phone link `{BASE}/phone#<session_id>.<phone_secret>` as a QR code. The secret is in the fragment, which browsers never send.
- Pending scans (TSV only; images are never stored) expire 24 hours after upload. Sessions expire 30 days after the PC or phone last used them.
- The PC tab polls `GET …/scans` every few seconds while visible and treats a scan id it already stored as already received, so delivery is at-least-once and safe to repeat.

## Compatibility

A request without `card_type` is an `auto` request (it used to mean `vocabulary`; the model now recognizes word lists itself). `en-de` and `fr-de` mean what they meant before Russian and English translations were added. Scans stored with the removed `qa` card type are refused by the PC tab (`card_type` other than `auto`/`vocabulary`/`textbook`) and acknowledged so they leave the relay. Scans without `page_kind` are shown without it.

## Errors

Any non-2xx status, timeout, malformed JSON, or invalid TSV is surfaced to the user as an extraction failure. No Anki notes are added when extraction fails.

Every response carries an `X-Request-ID` header naming the service's log record for that call. Clients may show it with server errors (5xx) as a reference; it is optional to read.
