# Extraction service contract

The bridge talks to a service at a base URL `{BASE}` that it learns from the install's access code. It sends one `multipart/form-data` POST per scanned page. A reference implementation lives in [`cloud/`](../cloud/); any service that follows this contract works. Model-provider credentials stay server-side.

## Access codes

An access code is `wk1-` followed by base64url (no padding) of `<BASE> <token>`, with one space between them. Each bridge install gets its own token, so installs can be revoked one at a time. The bridge stores the token in the OS credential store.

## Checking a code

- `GET {BASE}/whoami` with `Authorization: Bearer <token>`.
- `200` with `{"install": "<install-name>"}` for a valid token; `401` otherwise. The bridge calls this when a user enters a code and saves the code only if the call succeeds.

## Request

- `POST {BASE}/extract`
- Header: `Authorization: Bearer <token>`, the install's token. Requests without a valid token get `401`.
- Fields:
  - `image` (file, required): the workbook photo. Content type `image/jpeg`, `image/png`, or `image/webp`; at most 12 MiB.
  - `language_pair` (string, required): `en-de` or `fr-de`.
  - `format` (string, required): must be `tsv`.
- Transport: HTTPS is required. The bridge refuses plain-HTTP endpoints except `localhost`, `127.0.0.1`, and `::1`. The bridge's client timeout is 110 seconds; the reference service gives the model provider 90 seconds.

## Response

- HTTP `200` with a JSON object: `{"tsv": "<UTF-8 TSV string>", "rows_dropped": <int>}`. `rows_dropped` is optional: consumers must ignore unknown fields, and implementations may omit it.
- `tsv` is at most 1 MiB.
- The first row is a header: `German<TAB>English` for `en-de`, `German<TAB>French` for `fr-de`. Header casing is ignored and a leading BOM is tolerated. A header naming the other language pair is rejected by the bridge.
- Each following row is exactly two tab-separated cells: `German<TAB><other language>`. Cells must be non-empty and at most 300 characters each; rows with any other cell count are rejected.
- The bridge de-duplicates exact (normalized) pairs within the response before showing the preview.

## Errors

Any non-2xx status, timeout, malformed JSON, or invalid TSV is surfaced to the user as an extraction failure. No Anki notes are added when extraction fails.
