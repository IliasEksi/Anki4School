# Infrastructure (Terraform)

This directory contains the full GCP topology of the Wortkarten cloud extraction
service as code: enabled APIs, Artifact Registry, the `extraction-api-key`
secret container, service accounts and IAM bindings, the Workload Identity
Federation setup, and the Cloud Run service.

The container contents (`cloud/`) are deployed separately by
`.github/workflows/deploy-cloud.yml`, which only builds and pushes the image and
points the Cloud Run service at it. Terraform ignores image changes, so app
deploys and infrastructure changes never fight each other.

## Prerequisites (one time, on your machine)

1. Create the target GCP project (e.g. `wortkarten-cloud`), attach billing.
2. `gcloud auth application-default login`
3. Create the state bucket (never managed by Terraform):

```bash
gcloud storage buckets create gs://wortkarten-tfstate --location=europe-west3 \
  --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update gs://wortkarten-tfstate --versioning
```

## Bootstrap (one time, from this directory)

`infra/bootstrap/` exists only to solve the chicken-and-egg problem: CI cannot
authenticate to GCP before the Workload Identity pool and deploy service account
exist. Run it once locally:

```bash
cd infra/bootstrap
terraform init
terraform apply -var project_id=wortkarten-cloud -var state_bucket=wortkarten-tfstate
```

It prints two values that must go to the repository's Actions secrets:

- `GCP_WORKLOAD_IDENTITY_PROVIDER`
- `GCP_SERVICE_ACCOUNT`

Keep `infra/bootstrap/terraform.tfstate*` somewhere safe (it is git-ignored);
after the first CI apply of the main module this directory is never used again.

## Seed the API key (one time)

The bearer token value is never stored in Terraform state. Create the secret
version out of band:

```bash
openssl rand -hex 32 | gcloud secrets create extraction-api-key \
  --project=wortkarten-cloud --data-file=-
```

Retrieve it once to configure the bridge `.env`:

```bash
gcloud secrets versions access latest --secret=extraction-api-key --project=wortkarten-cloud
```

## CI

- `GCP_PROJECT_ID` must be set as a repository **variable** (Settings →
  Secrets and variables → Actions → Variables). Both infra workflows read it.
- `GCP_TFSTATE_BUCKET` must be set as a repository **variable** too (the state
  bucket name, e.g. `wortkarten-tfstate`).
- Pull requests run `terraform fmt -check`, `init`, and `plan`, and post the
  plan as a PR comment.
- Pushes to `main` that touch `infra/**` run `terraform apply`.
- Pushes to `main` that touch `cloud/**` build and push the image and update
  the Cloud Run service's image only.

## Local run

```bash
cd infra
terraform init \
  -backend-config="bucket=wortkarten-tfstate" \
  -var project_id=wortkarten-cloud \
  -var state_bucket=wortkarten-tfstate
terraform plan -var project_id=wortkarten-cloud -var state_bucket=wortkarten-tfstate
```

## Security notes

- The WIF provider accepts tokens only from the `Deploy cloud service` workflow
  on `refs/heads/main` of this repository. Forks and other branches cannot mint
  GCP credentials.
- The Cloud Run service is publicly invokable (`roles/run.invoker` public) by
  design: the desktop bridge calls it from arbitrary home networks. The bearer
  token in the `extraction-api-key` secret is the application-level auth.
- Rotate the token with `gcloud secrets versions add` followed by a Cloud Run
  service restart, then update the bridge `.env`.

## Switching model or provider

`infra/variables.tf` exposes `extraction_model`, `model_provider`
(`vertex` | `gemini` | `openai`), and `model_base_url`. Set them in a
`terraform.tfvars` or a plan/apply `-var`, then merge: `Infra apply` redeploys
the env vars on the Cloud Run service. For `model_provider = "openai"`,
Terraform creates a `model-api-key` secret container; seed its value out of
band first (see cloud/README.md) or the deploy will fail. The image itself does
not change.

## Vertex AI location and data residency

`vertex_location` overrides the Vertex AI endpoint location for
`model_provider = "vertex"` (default: the region, `europe-west3`, keeping
workbook photos in the EU). Newer Gemini models may be served only via the
`global` endpoint — set `vertex_location = "global"` for those, understanding
that the global endpoint does not pin processing to the EU.
