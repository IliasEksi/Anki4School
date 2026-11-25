#!/usr/bin/env bash
# One-time GCP setup for the Wortkarten cloud extraction service.
# Safe to re-run: every step checks whether the resource already exists.
# Run in Cloud Shell (or locally with `gcloud auth login` done) against a project you own:
#   PROJECT_ID=<gcp-project-id> ./setup-gcp.sh
# Optional env: REGION (default us-central1), GITHUB_REPO (default IliasEksi/Anki4School)
set -euo pipefail

PROJECT_ID="${1:-${PROJECT_ID:-}}"
REGION="${REGION:-us-central1}"
GITHUB_REPO="${GITHUB_REPO:-IliasEksi/Anki4School}"
AR_REPO="cloud-run-source"
SECRET_ID="extraction-api-key"
POOL_ID="github-pool"
PROVIDER_ID="github-oidc"
DEPLOY_SA_ID="wortkarten-deploy"
RUN_SA_ID="wortkarten-run"

if [[ -z "$PROJECT_ID" ]]; then
  echo "usage: PROJECT_ID=<gcp-project-id> ./setup-gcp.sh   (or pass the project id as the first argument)" >&2
  exit 1
fi

if [[ -z "$(gcloud auth list --filter=status:ACTIVE --format='value(account)' | head -n1)" ]]; then
  echo "not authenticated: run 'gcloud auth login' first" >&2
  exit 1
fi

gcloud config set project "$PROJECT_ID" --quiet
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
echo "project=${PROJECT_ID} number=${PROJECT_NUMBER} region=${REGION} github_repo=${GITHUB_REPO}"

echo "== enabling APIs"
gcloud services enable \
  cloudresourcemanager.googleapis.com serviceusage.googleapis.com \
  iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com \
  run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  secretmanager.googleapis.com aiplatform.googleapis.com logging.googleapis.com \
  --project "$PROJECT_ID"

echo "== artifact registry repository"
if ! gcloud artifacts repositories describe "$AR_REPO" --location="$REGION" --project="$PROJECT_ID" >/dev/null 2>&1; then
  gcloud artifacts repositories create "$AR_REPO" --repository-format=docker --location="$REGION" \
    --description="Wortkarten cloud service images" --project="$PROJECT_ID" --quiet
fi

echo "== cloud build service agent"
gcloud beta services identity create --service=cloudbuild.googleapis.com --project="$PROJECT_ID" >/dev/null 2>&1 || true
CB_AGENT="service-${PROJECT_NUMBER}@gcp-sa-cloudbuild.iam.gserviceaccount.com"
gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:${CB_AGENT}" \
  --role="roles/cloudbuild.serviceAgent" --condition=None --quiet
for member in "serviceAccount:${CB_AGENT}" "serviceAccount:${PROJECT_NUMBER}@cloudbuild.gserviceaccount.com"; do
  gcloud artifacts repositories add-iam-policy-binding "$AR_REPO" --location="$REGION" --project="$PROJECT_ID" \
    --member="$member" --role="roles/artifactregistry.writer" --condition=None --quiet
done

echo "== bearer-token secret (random value piped via stdin; it is never printed or put in argv)"
if ! gcloud secrets describe "$SECRET_ID" --project="$PROJECT_ID" >/dev/null 2>&1; then
  openssl rand -hex 32 | gcloud secrets create "$SECRET_ID" --project="$PROJECT_ID" \
    --replication-policy=automatic --data-file=- --quiet
fi

echo "== service accounts (deploy = CI identity, run = Cloud Run runtime identity)"
DEPLOY_SA="${DEPLOY_SA_ID}@${PROJECT_ID}.iam.gserviceaccount.com"
RUN_SA="${RUN_SA_ID}@${PROJECT_ID}.iam.gserviceaccount.com"
for sa_id in "$DEPLOY_SA_ID" "$RUN_SA_ID"; do
  if ! gcloud iam service-accounts describe "${sa_id}@${PROJECT_ID}.iam.gserviceaccount.com" --project="$PROJECT_ID" >/dev/null 2>&1; then
    gcloud iam service-accounts create "$sa_id" --project="$PROJECT_ID" --quiet \
      --display-name="Wortkarten ${sa_id#wortkarten-}"
  fi
done

echo "== IAM bindings (least privilege: secret-level and repo-level where possible)"
gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:${DEPLOY_SA}" \
  --role="roles/run.admin" --condition=None --quiet
gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:${DEPLOY_SA}" \
  --role="roles/cloudbuild.builds.editor" --condition=None --quiet
gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:${DEPLOY_SA}" \
  --role="roles/artifactregistry.writer" --condition=None --quiet
gcloud iam service-accounts add-iam-policy-binding "$RUN_SA" --project="$PROJECT_ID" \
  --member="serviceAccount:${DEPLOY_SA}" --role="roles/iam.serviceAccountUser" --condition=None --quiet
gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:${RUN_SA}" \
  --role="roles/aiplatform.user" --condition=None --quiet
gcloud secrets add-iam-policy-binding "$SECRET_ID" --project="$PROJECT_ID" \
  --member="serviceAccount:${RUN_SA}" --role="roles/secretmanager.secretAccessor" --condition=None --quiet

echo "== workload identity federation (GitHub OIDC restricted to ${GITHUB_REPO})"
if ! gcloud iam workload-identity-pools describe "$POOL_ID" --location=global --project="$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools create "$POOL_ID" --location=global --project="$PROJECT_ID" \
    --display-name="GitHub Actions" --quiet
fi
if ! gcloud iam workload-identity-pools providers describe "$PROVIDER_ID" --location=global \
    --workload-identity-pool="$POOL_ID" --project="$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools providers create-oidc "$PROVIDER_ID" --location=global \
    --workload-identity-pool="$POOL_ID" --project="$PROJECT_ID" \
    --issuer-uri="https://token.actions.githubusercontent.com" \
    --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.repository_owner=assertion.repository_owner,attribute.repository_id=assertion.repository_id" \
    --attribute-condition="assertion.repository == '${GITHUB_REPO}'" --quiet
fi
gcloud iam service-accounts add-iam-policy-binding "$DEPLOY_SA" --project="$PROJECT_ID" \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/attribute.repository/${GITHUB_REPO}" \
  --condition=None --quiet

PROVIDER_RESOURCE="projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/providers/${PROVIDER_ID}"
echo
echo "setup complete for project ${PROJECT_ID}."
echo "Configure GitHub repo ${GITHUB_REPO} (Settings > Secrets and variables > Actions):"
echo "  secret   GCP_WORKLOAD_IDENTITY_PROVIDER = ${PROVIDER_RESOURCE}"
echo "  secret   GCP_SERVICE_ACCOUNT            = ${DEPLOY_SA}"
echo "  variable GCP_PROJECT_ID                 = ${PROJECT_ID}"
echo
echo "The bearer token exists only in Secret Manager secret '${SECRET_ID}'."
echo "Retrieve it once to put in the bridge .env as EXTRACTION_API_KEY:"
echo "  gcloud secrets versions access latest --secret=${SECRET_ID} --project=${PROJECT_ID}"
echo "Then push to main: .github/workflows/deploy-cloud.yml builds cloud/ and deploys to Cloud Run."
