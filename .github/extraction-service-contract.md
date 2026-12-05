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
  - `image` (file, required): the page photo. Content type `image/jpeg`, `image/png`, or `image/webp`; at most 12 MiB.
  - `card_type` (string, optional): `vocabulary` (the default when the field is absent) for a vocabulary list, or `qa` for an ordinary textbook page turned into question → answer cards.
  - `language_pair` (string): `en-de` or `fr-de`. Required when `card_type` is `vocabulary`; ignored for `qa`.
  - `format` (string, required): must be `tsv`.
- Transport: HTTPS, except for a service on `localhost`, `127.0.0.1` or `::1` (development). Clients wait up to 110 seconds; the reference service gives the model provider 90 seconds.
- The body size (declared `Content-Length` at most 13 MiB), the token and the per-install rate limit (`429`) are checked before the upload is read.

### Response

- HTTP `200` with a JSON object: `{"tsv": "<UTF-8 TSV string>", "rows_dropped": <int>}`. `rows_dropped` is optional: consumers must ignore unknown fields, and implementations may omit it.
- `tsv` is at most 1 MiB.
- The first row is a header. Header casing is ignored and a leading BOM is tolerated.
  - `vocabulary`: `German<TAB>English` for `en-de`, `German<TAB>French` for `fr-de`. A header naming the other language pair is rejected by the PC tab. Each following row is `German<TAB><other language>`; cells at most 300 characters.
  - `qa`: `Front<TAB>Back`. Each following row is `<question><TAB><answer>`, written in the language of the page; cells at most 500 characters.
- Every row is exactly two tab-separated, non-empty cells; rows with any other cell count are rejected.
- The PC tab de-duplicates exact (normalized) pairs within the response before showing the review.

## Relay: phone → PC tab

The phone cannot reach the PC, so pages travel through the service. All relay endpoints answer `401` with a `detail` message for a wrong, expired or swapped secret, or when the session's install token was revoked.

| Call | Auth (`Authorization: Bearer …`) | Result |
|---|---|---|
| `POST /api/sessions` | install token | `{"session_id", "pc_secret", "phone_secret"}`: a new pairing session. |
| `POST /api/sessions/{id}/scans` | phone secret | Multipart `image`, `card_type`, `language_pair` as for `/extract` (no `format`). Extracts the page and stores the TSV as a pending scan. `{"scan_id", "rows", "rows_dropped"}`. Size, secret and rate limit are checked before the upload is read; `429` also when 50 scans are already pending. |
| `GET /api/sessions/{id}/scans` | PC secret | `{"scans": [{"id", "tsv", "rows_dropped", "card_type", "language_pair", "created_at"}], "phone_seen_at"}`: pending scans, oldest first, at most 20. |
| `DELETE /api/sessions/{id}/scans/{scan_id}` | PC secret | `{"ok": true}`. The PC calls it after storing the scan; the service forgets it. |
| `GET /api/sessions/{id}/status` | phone secret | `{"pc_seen_at", "install"}`, so the phone can tell whether the PC tab is open. |

- `session_id` and `scan_id` are 32 lowercase hex characters. The service stores only SHA-256 digests of the secrets.
- Limits (`429`, checked before any store read where possible): a client IP gets 20 failed relay authentications per minute, after which every relay call from it is refused for the rest of that minute; a session gets 120 calls per minute; phone uploads count against the install's rate limit. An install keeps at most 5 sessions: creating a sixth ends the least recently used one (its PC tab pairs again by itself; its phone must scan the new code).
- The PC shows the phone link `{BASE}/phone#<session_id>.<phone_secret>` as a QR code. The secret is in the fragment, which browsers never send.
- Pending scans (TSV only; images are never stored) expire 24 hours after upload. Sessions expire 30 days after the PC or phone last used them.
- The PC tab polls `GET …/scans` every few seconds while visible and treats a scan id it already stored as already received, so delivery is at-least-once and safe to repeat.

## Compatibility

A request without `card_type` is a vocabulary request. A service that predates `card_type` ignores the field and rejects `qa` requests (no `language_pair`, `422`).

## Errors

Any non-2xx status, timeout, malformed JSON, or invalid TSV is surfaced to the user as an extraction failure. No Anki notes are added when extraction fails.
