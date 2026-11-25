# Cloud extraction service

Reference implementation of the hosted image-to-TSV service described in [../.github/extraction-service-contract.md](../.github/extraction-service-contract.md). It is designed to run on **Google Cloud Run**: the PC bridge (`backend/`) calls it over HTTPS with a bearer token; AnkiConnect stays on the PC.

- `POST /` (or `/extract`) with multipart fields `image`, `language_pair`, `format=tsv`, header `Authorization: Bearer $EXTRACTION_API_KEY`, returns `{"tsv": "..."}`.
- Model provider: Vertex AI (Gemini) via the Cloud Run service account when `GOOGLE_CLOUD_PROJECT` is set, otherwise the Gemini API via `GEMINI_API_KEY`. Provider credentials never leave the cloud side.
- The service is stateless, keeps images in memory only, and logs metadata (sizes, row count, latency) — never image bytes.

## One-time GCP setup

Run once in [Cloud Shell](https://console.cloud.google.com) (or locally after `gcloud auth login`), against a project you own:

```bash
PROJECT_ID=<gcp-project-id> ./setup-gcp.sh
```

The script is idempotent and follows current GCP least-privilege guidance: it enables the required APIs, creates the `cloud-run-source` Artifact Registry repo, creates the `extraction-api-key` secret with a random value **piped via stdin** (never printed, never in shell history or argv), creates two service accounts (`wortkarten-deploy` for CI, `wortkarten-run` for the Cloud Run runtime) with scoped roles (secret-level `secretAccessor` on the one secret, repo-level Artifact Registry writer for the Cloud Build agent, `roles/aiplatform.user` for Vertex AI, `roles/iam.serviceAccountUser` only on the runtime SA), and sets up Workload Identity Federation with a GitHub OIDC provider whose **attribute condition restricts admission to this repository** (`assertion.repository == 'IliasEksi/Anki4School'`) — required because GitHub uses one issuer for all repos. No service-account keys are created anywhere.

It prints the two GitHub repo secrets to configure (`GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_SERVICE_ACCOUNT`) and the command to retrieve the bearer token once for the bridge `.env`. Set the secrets under **Settings > Secrets and variables > Actions**. The workflow derives the project ID from the authenticated service account. The setup defaults to `europe-west3`, matching the workflow; if you override `REGION`, update the workflow region to match. If you previously ran the script with its old `us-central1` default, rerun it to provision the registry in `europe-west3`.

To use a Gemini API key instead of Vertex AI, additionally create a `gemini-api-key` secret (`printf '%s' "$KEY" | gcloud secrets create gemini-api-key --data-file=- --replication-policy=automatic`) and add `GEMINI_API_KEY=gemini-api-key:latest` to the `--set-secrets` flag below.

## Deploy

Pushing changes under `cloud/` to `main` triggers `.github/workflows/deploy-cloud.yml` (also runnable manually). Equivalent manual commands:

```bash
TAG=$(git rev-parse --short HEAD)
gcloud auth configure-docker "$REGION-docker.pkg.dev"
docker build --tag "$REGION-docker.pkg.dev/$PROJECT/cloud-run-source/wortkarten-extraction:$TAG" cloud
docker push "$REGION-docker.pkg.dev/$PROJECT/cloud-run-source/wortkarten-extraction:$TAG"
gcloud run deploy wortkarten-extraction \
  --image "$REGION-docker.pkg.dev/$PROJECT/cloud-run-source/wortkarten-extraction:$TAG" \
  --region "$REGION" \
  --service-account "wortkarten-run@$PROJECT.iam.gserviceaccount.com" \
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
