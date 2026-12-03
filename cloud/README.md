# Cloud extraction service

Reference implementation of the hosted image-to-TSV service described in [../.github/extraction-service-contract.md](../.github/extraction-service-contract.md). It is designed to run on **Google Cloud Run**: the PC bridge (`backend/`) calls it over HTTPS with a bearer token; AnkiConnect stays on the PC.

- `POST /` (or `/extract`) with multipart fields `image`, `card_type` (`vocabulary`, the default, or `qa` for question/answer cards from a textbook page), `language_pair` (vocabulary only), `format=tsv`, header `Authorization: Bearer <install token>`, returns `{"tsv": "..."}`.
- `GET /whoami` with the same header returns `{"install": "<install-name>"}`; the bridge's setup page uses it to check an access code.
- Model provider: Vertex AI (Gemini) via the Cloud Run service account when `GOOGLE_CLOUD_PROJECT` is set, otherwise the Gemini API via `GEMINI_API_KEY`. Provider credentials never leave the cloud side.
- The service is stateless, keeps images in memory only, and logs metadata (sizes, row count, latency) — never image bytes.

## One-time GCP setup

The GCP topology (service accounts, Workload Identity Federation, Artifact Registry, the `extraction-api-key` secret, and the Cloud Run service itself) is managed as Terraform in [../infra/](../infra/). Follow the runbook in [../infra/README.md](../infra/README.md): run `infra/bootstrap/` once locally, seed the secret, and set the repository variables (`GCP_PROJECT_ID`, `GCP_TFSTATE_BUCKET`) and secrets (`GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_SERVICE_ACCOUNT`).

To use a Gemini API key instead of Vertex AI, create a `gemini-api-key` secret and add a `GEMINI_API_KEY` env var sourced from it in `infra/cloudrun.tf` (next to `MODEL_API_KEY`).

## Deploy

Pushing changes under `cloud/` to `main` triggers `.github/workflows/deploy-cloud.yml` (also runnable manually). The workflow builds and pushes the image and updates the Cloud Run service's image only; everything else (service account, env vars, secrets, limits) is owned by Terraform in `../infra/`. Equivalent manual commands:

```bash
TAG=$(git rev-parse --short HEAD)
gcloud auth configure-docker "$REGION-docker.pkg.dev"
docker build --tag "$REGION-docker.pkg.dev/$PROJECT/cloud-run-source/wortkarten-extraction:$TAG" cloud
docker push "$REGION-docker.pkg.dev/$PROJECT/cloud-run-source/wortkarten-extraction:$TAG"
gcloud run services update wortkarten-extraction \
  --image "$REGION-docker.pkg.dev/$PROJECT/cloud-run-source/wortkarten-extraction:$TAG" \
  --region "$REGION" --project "$PROJECT"
```

The service is publicly invokable (`roles/run.invoker` bound to `allUsers` in Terraform) because the bridge calls it from arbitrary home networks; the app itself rejects requests without a valid install token (401, or 503 when no tokens are configured).

## Installs and access codes

Every bridge install has its own token. The `extraction-api-key` secret holds one `<install-name> <token>` line per install (`#` comments allowed). The service reads it from a mounted file (`TOKENS_FILE`, `/secrets/tokens` on Cloud Run) and re-reads it every 60 seconds, so changes need no redeploy. A secret holding a single bare token, the format before per-install tokens, still works as install `default`.

Manage installs with `installs.sh` (needs `gcloud`, `openssl`, `base64`):

```bash
PROJECT=wortkarten-cloud ./installs.sh add kitchen-laptop   # prints the access code once
PROJECT=wortkarten-cloud ./installs.sh list
PROJECT=wortkarten-cloud ./installs.sh remove kitchen-laptop
```

Each change adds a new secret version and disables the previous one, so a revoked token does not stay readable in old versions. The access code (`wk1-…`) bundles the service URL and the install's token; the user pastes it into the bridge's setup page, which checks it with `/whoami` and stores the token in the PC's credential store. Use install names without personal data: they appear in the service logs (`install=…`), and the rate limit (`RATE_LIMIT_PER_MINUTE`, default 30) applies per install.

## Local development

```bash
python -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
EXTRACTION_API_KEY=test-key .venv/bin/python -m pytest
PORT=8080 EXTRACTION_API_KEY=test-key GEMINI_API_KEY=<key> .venv/bin/uvicorn service:app --port 8080
```

Locally, without a token file, the single `EXTRACTION_API_KEY` acts as install `default`. To try several installs, point `TOKENS_FILE` at a file with `<install-name> <token>` lines. Set `ALLOW_UNAUTHENTICATED=true` only for local smoke tests without any token (the service logs a warning at startup when it is set); the rate limit then applies per client IP, taken from the last `X-Forwarded-For` entry.

Requests to `/extract` are checked for the token, a declared body size of at most 13 MiB, and the rate limit (`429` when exceeded) before the upload is parsed. The limit is per instance, so the effective ceiling is higher when Cloud Run scales out.

## End-to-end smoke test

After any deploy, model change, or token rotation, run the full HTTP path once
with a real page photo (`./smoke.sh` is provider-agnostic — it only speaks
the HTTP contract above):

```bash
./smoke.sh "https://<cloud-run-service-url>" "<an install token>" page.jpg        # vocabulary, en-de
./smoke.sh "https://<cloud-run-service-url>" "<an install token>" textbook.jpg qa # question/answer cards
```

It checks `/health`, then an authenticated `POST /extract`, and fails unless
the response is valid TSV with at least one card row. Then do one scan
through the phone UI (photo → consent → preview → add to Anki) to verify the
bridge and AnkiConnect legs.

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
