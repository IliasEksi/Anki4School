# Cloud service

The whole hosted side of Wortkarten, designed to run on **Google Cloud Run**. The HTTP contract is in [../.github/extraction-service-contract.md](../.github/extraction-service-contract.md). One service serves:

- **The website** (`frontend/`, built into the image as `static/`): `/` is the PC tab, which talks to AnkiConnect on the user's PC; `/phone` is the phone's camera page.
- **Extraction**: `POST /` (or `/extract`) with multipart fields `image`, `card_type` (`vocabulary`, the default, for a vocabulary list, or `textbook` for any page of a language textbook), `language_pair` (`<learned>-<translation>`: `en-de`, `fr-de`, `ru-de`, `fr-en`, `ru-en`), `format=tsv`, header `Authorization: Bearer <install token>`, returns `{"tsv": "..."}`. `GET /whoami` with the same header returns `{"install": "<install-name>"}`; the PC's setup uses it to check an access code.
- **The relay** (`relay.py`) between the phone and the PC tab: the PC creates a pairing session with the install token, the phone uploads photos with the session's phone secret, and the PC collects the extracted cards with its own secret. Only the TSV is stored (Firestore, `RELAY_STORE=firestore`), until the PC acknowledges it or for 24 hours; sessions expire after 30 days without use.
- Model provider: Vertex AI (Gemini) via the Cloud Run service account when `GOOGLE_CLOUD_PROJECT` is set, otherwise the Gemini API via `GEMINI_API_KEY`. Provider credentials never leave the cloud side.
- Images stay in memory only. Logs hold metadata (sizes, row count, latency), never image bytes or card text.

## One-time GCP setup

The GCP topology (service accounts, Workload Identity Federation, Artifact Registry, the `extraction-api-key` secret, and the Cloud Run service itself) is managed as Terraform in [../infra/](../infra/). Follow the runbook in [../infra/README.md](../infra/README.md): run `infra/bootstrap/` once locally, seed the secret, and set the repository variables (`GCP_PROJECT_ID`, `GCP_TFSTATE_BUCKET`) and secrets (`GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_SERVICE_ACCOUNT`).

To use a Gemini API key instead of Vertex AI, create a `gemini-api-key` secret and add a `GEMINI_API_KEY` env var sourced from it in `infra/cloudrun.tf` (next to `MODEL_API_KEY`).

## Deploy

Pushing changes under `cloud/` or `frontend/` to `main` triggers `.github/workflows/deploy-cloud.yml` (also runnable manually). The workflow tests both, builds the website and the service into one image, pushes it and updates the Cloud Run service's image only; everything else (service account, env vars, secrets, limits) is owned by Terraform in `../infra/`. Equivalent manual commands:

```bash
TAG=$(git rev-parse --short HEAD)
gcloud auth configure-docker "$REGION-docker.pkg.dev"
docker build --tag "$REGION-docker.pkg.dev/$PROJECT/cloud-run-source/wortkarten-extraction:$TAG" -f cloud/Dockerfile .   # from the repository root
docker push "$REGION-docker.pkg.dev/$PROJECT/cloud-run-source/wortkarten-extraction:$TAG"
gcloud run services update wortkarten-extraction \
  --image "$REGION-docker.pkg.dev/$PROJECT/cloud-run-source/wortkarten-extraction:$TAG" \
  --region "$REGION" --project "$PROJECT"
```

The service is publicly invokable (`roles/run.invoker` bound to `allUsers` in Terraform) because browsers call it from arbitrary networks; the app itself authenticates every API call with an install token or a session secret (401, or 503 when no tokens are configured).

## Installs and access codes

Every install (one user's PC browser) has its own token. The `extraction-api-key` secret holds one `<install-name> <token>` line per install (`#` comments allowed). The service reads it from a mounted file (`TOKENS_FILE`, `/secrets/tokens` on Cloud Run) and re-reads it every 60 seconds, so changes need no redeploy. A secret holding a single bare token, the format before per-install tokens, still works as install `default`.

Manage installs with `installs.sh` (needs `gcloud`, `openssl`, `base64`):

```bash
PROJECT=wortkarten-cloud ./installs.sh add kitchen-laptop   # prints the access code once
PROJECT=wortkarten-cloud ./installs.sh list
PROJECT=wortkarten-cloud ./installs.sh remove kitchen-laptop
```

Each change adds a new secret version and disables the previous one, so a revoked token does not stay readable in old versions. The access code (`wk1-…`) bundles the service URL and the install's token; the user pastes it into the website on the PC, which checks it with `/whoami` and keeps the token in that browser's storage. Revoking an install also ends its phone pairings. Use install names without personal data: they appear in the service logs (`install=…`), and the rate limit (`RATE_LIMIT_PER_MINUTE`, default 30) applies per install.

## Local development

```bash
python -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
EXTRACTION_API_KEY=test-key .venv/bin/python -m pytest
PORT=8080 RELAY_STORE=memory EXTRACTION_API_KEY=test-key GEMINI_API_KEY=<key> .venv/bin/uvicorn service:app --port 8080
```

`RELAY_STORE=memory` (the default) keeps the relay in the process: fine for one local process, wrong on Cloud Run, where Terraform sets `firestore`. The website is served from `static/` in the image, or `../frontend/dist` in the repository (`FRONTEND_DIST` overrides it); build it first with `npm run build` in `frontend/`.

Locally, without a token file, the single `EXTRACTION_API_KEY` acts as install `default`. To try several installs, point `TOKENS_FILE` at a file with `<install-name> <token>` lines. Set `ALLOW_UNAUTHENTICATED=true` only for local smoke tests without any token (the service logs a warning at startup when it is set); the rate limit then applies per client IP, taken from the last `X-Forwarded-For` entry.

Requests to `/extract` and phone uploads (`POST /api/sessions/{id}/scans`) are checked for the token or phone secret, a declared body size of at most 13 MiB, and the rate limit (`429` when exceeded) before the upload is parsed. The limit is per instance, so the effective ceiling is higher when Cloud Run scales out.

The PC and phone secrets of a pairing session are HMACs of the session id under `RELAY_SIGNING_KEY` (secret `relay-signing-key`, see [../infra/README.md](../infra/README.md)), so a wrong or made-up secret is rejected without reading Firestore: only real pairings cause reads. Each session gets `RELAY_CALLS_PER_MINUTE` (default 120, per instance) calls. Without the key, local runs use a random key per process; on Cloud Run, pairing answers 503. An install keeps at most 5 pairing sessions; a new one ends the least recently used.

## End-to-end smoke test

After any deploy, model change, or token rotation, run the full HTTP path once
with a real page photo (`./smoke.sh` is provider-agnostic — it only speaks
the HTTP contract above):

```bash
./smoke.sh "https://<cloud-run-service-url>" "<an install token>" page.jpg        # vocabulary, en-de
./smoke.sh "https://<cloud-run-service-url>" "<an install token>" textbook.jpg ru-de textbook  # a Russian textbook page
```

It checks `/health`, then an authenticated `POST /extract`, and fails unless
the response is valid TSV with at least one card row. Then do one scan
through the website (pair the phone → photo → consent → review on the PC →
add to Anki) to verify the relay and AnkiConnect legs.

## Model and provider choice

Both the model and the provider are **configuration, not code**. The service
reads `MODEL_PROVIDER` and `EXTRACTION_MODEL` and supports three providers:

| `MODEL_PROVIDER` | Backend | Requires |
|---|---|---|
| `vertex` (default) | Vertex AI (Gemini) via the service account | `GOOGLE_CLOUD_PROJECT`, `VERTEX_LOCATION` (default `global`, which is not EU-pinned; see [../infra/README.md](../infra/README.md#vertex-ai-location-and-data-residency)) |
| `gemini` | Gemini API via key | `GEMINI_API_KEY` |
| `openai` | Any OpenAI-compatible `/chat/completions` endpoint: DashScope (Qwen), OpenRouter, vLLM, OpenAI | `MODEL_BASE_URL`, `MODEL_API_KEY` (must be a multimodal model) |

To switch (e.g. to Qwen-VL on DashScope), set in Terraform:

```hcl
model_provider   = "openai"
model_base_url   = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"
extraction_model = "qwen-vl-max-latest"
```

then seed the provider key once out of band:

```bash
printf '%s' "$DASHSCOPE_API_KEY" | gcloud secrets create model-api-key --project=$PROJECT --data-file=-
```

and merge; `Infra apply` redeploys the service with the new env vars. Verify with
`./smoke.sh`. Note Qwen3-Max is text-only — for photo input use a Qwen-VL model.

### How the model is asked

The prompt asks for JSON cards with named sides (`german`/`english` or
`french`, `question`/`answer`), so the model cannot swap the columns of a page
that prints the foreign word first. With the Gemini providers the response is
constrained by a JSON schema (`card_schema`); the service turns the cards into
the contract's TSV. A response cut off at the output limit keeps its complete
cards, and a model that answers in TSV anyway (some OpenAI-compatible ones) is
still accepted.

Two Gemini 3 settings, also Terraform variables (`thinking_level`, `media_resolution`):

| Variable | Default | Meaning |
|---|---|---|
| `THINKING_LEVEL` | `medium` | `minimal`/`low`/`medium`/`high`. Flash-Lite's own default is `minimal`, too little for page layouts. Set it empty for models without thinking levels (Gemini 2.5). |
| `MEDIA_RESOLUTION` | `high` | How finely the model sees the photo; `high` keeps small print and accents legible. Empty means the model's default. |

No temperature is sent to Gemini: Gemini 3 is tuned for its default, and 3.5
models ignore a custom value. The `openai` provider still sends `temperature: 0`.
