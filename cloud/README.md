# Cloud extraction service

Reference implementation of the hosted image-to-TSV service described in [../.github/extraction-service-contract.md](../.github/extraction-service-contract.md). It is designed to run on **Google Cloud Run**: the PC bridge (`backend/`) calls it over HTTPS with a bearer token; AnkiConnect stays on the PC.

- `POST /` (or `/extract`) with multipart fields `image`, `language_pair`, `format=tsv`, header `Authorization: Bearer $EXTRACTION_API_KEY`, returns `{"tsv": "..."}`.
- Model provider: Vertex AI (Gemini) via the Cloud Run service account when `GOOGLE_CLOUD_PROJECT` is set, otherwise the Gemini API via `GEMINI_API_KEY`. Provider credentials never leave the cloud side.
- The service is stateless, keeps images in memory only, and logs metadata (sizes, row count, latency) — never image bytes.

## One-time GCP setup

```bash
PROJECT=<gcp-project>
REGION=us-central1

gcloud config set project "$PROJECT"
gcloud services enable run.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com aiplatform.googleapis.com

gcloud artifacts repositories create cloud-run-source --repository-format=docker --location="$REGION"

printf '%s' "$(openssl rand -hex 32)" | gcloud secrets create extraction-api-key --data-file=- --replication-policy=automatic
# Only if using the Gemini API key instead of Vertex AI:
# gcloud secrets create gemini-api-key --replication-policy=automatic
# printf '%s' "$GEMINI_API_KEY" | gcloud secrets versions add gemini-api-key --data-file=-
```

The Cloud Run runtime service account needs `roles/aiplatform.user` when using Vertex AI. For CI deploys, create a deploy service account with `roles/run.admin`, `roles/artifactregistry.writer`, `roles/secretmanager.secretAccessor`, `roles/iam.serviceAccountUser`, and Workload Identity Federation for this GitHub repo, then set repo secrets `GCP_SERVICE_ACCOUNT`, `GCP_WORKLOAD_IDENTITY_PROVIDER` and repo variable `GCP_PROJECT_ID`.

## Deploy

Pushing changes under `cloud/` to `main` triggers `.github/workflows/deploy-cloud.yml` (also runnable manually). Equivalent manual commands:

```bash
TAG=$(git rev-parse --short HEAD)
gcloud builds submit cloud --tag "$REGION-docker.pkg.dev/$PROJECT/cloud-run-source/wortkarten-extraction:$TAG"
gcloud run deploy wortkarten-extraction \
  --image "$REGION-docker.pkg.dev/$PROJECT/cloud-run-source/wortkarten-extraction:$TAG" \
  --region "$REGION" \
  --allow-unauthenticated \
  --timeout 120 --max-instances 10 --memory 1Gi \
  --set-env-vars "GOOGLE_CLOUD_PROJECT=$PROJECT,VERTEX_LOCATION=$REGION,EXTRACTION_MODEL=gemini-2.5-flash" \
  --set-secrets EXTRACTION_API_KEY=extraction-api-key:latest
```

`--allow-unauthenticated` only opens ingress to the container; the app itself rejects requests without a valid `EXTRACTION_API_KEY` bearer token (401/503). For stricter control, drop that flag and grant the bridge's identity `roles/run.invoker` instead.

## Bridge configuration

In the `.env` next to `wortkarten-bridge(.exe)`:

```
EXTRACTION_API_URL=https://<cloud-run-service-url>/extract
EXTRACTION_API_KEY=<value of the extraction-api-key secret>
```

## Local development

```bash
python -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
EXTRACTION_API_KEY=test-key .venv/bin/python -m pytest
PORT=8080 EXTRACTION_API_KEY=test-key GEMINI_API_KEY=<key> .venv/bin/uvicorn service:app --port 8080
```

Set `ALLOW_UNAUTHENTICATED=true` only for local smoke tests without a key.
