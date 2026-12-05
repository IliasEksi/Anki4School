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

It prints three values that must go to the repository's Actions secrets:

- `GCP_WORKLOAD_IDENTITY_PROVIDER`
- `GCP_SERVICE_ACCOUNT` (deploy identity, main branch only)
- `GCP_PLAN_SERVICE_ACCOUNT` (read-only identity for PR plans)

### Upgrading an existing bootstrap

If you bootstrapped before the plan/deploy split, re-run `terraform apply` in
`infra/bootstrap/` once with the same variables (and the saved local state), then
add the new `GCP_PLAN_SERVICE_ACCOUNT` secret. The apply also writes down in code
the project roles the deploy identity needs for the main module. Before applying,
compare them with what is granted today and remove any hand-made grants that
are no longer needed:

```bash
gcloud projects get-iam-policy wortkarten-cloud \
  --flatten=bindings --filter="bindings.members:wortkarten-deploy@" --format="value(bindings.role)"
```

Re-apply the bootstrap the same way whenever `deploy_roles` changes. The
Firestore relay added `roles/datastore.owner`: apply the bootstrap **before**
merging the change that adds `firestore.tf`, or the CI apply fails.

Keep `infra/bootstrap/terraform.tfstate*` somewhere safe (it is git-ignored).

## Seed the install tokens (one time)

Token values are never stored in Terraform state. The `extraction-api-key`
secret holds one `<install-name> <token>` line per install and is mounted
into the service as a file. Create it out of band with a first install:

```bash
printf 'my-pc %s\n' "$(openssl rand -hex 32)" | gcloud secrets create extraction-api-key \
  --project=wortkarten-cloud --data-file=-
```

After that, manage installs and print their access codes with
`cloud/installs.sh` (see [cloud/README.md](../cloud/README.md#installs-and-access-codes)).
An existing secret holding one bare token keeps working as install `default`.

## Seed the relay signing key (one time)

The relay derives the phone's and PC tab's pairing secrets from a server key,
so it can reject a wrong secret without reading Firestore. Create the secret
with its value before Terraform first applies `secret.tf` (which imports it):

```bash
openssl rand -base64 48 | tr -d '\n' | gcloud secrets create relay-signing-key \
  --project=wortkarten-cloud --replication-policy=automatic --data-file=-
```

To rotate it, add a new version (`gcloud secrets versions add relay-signing-key
--data-file=-`) and redeploy. This unpairs every PC tab and phone: PC tabs pair
again by themselves, phones must scan the new code.

## CI

- `GCP_PROJECT_ID` must be set as a repository **variable** (Settings →
  Secrets and variables → Actions → Variables). Both infra workflows read it.
- `GCP_TFSTATE_BUCKET` must be set as a repository **variable** too (the state
  bucket name, e.g. `wortkarten-tfstate`).
- Pull requests run `terraform fmt -check`, `init`, and `plan` (as the
  read-only plan identity, `-lock=false`), and post the plan as a PR comment.
- Pushes to `main` that touch `infra/**` run `terraform apply`.
- Pushes to `main` that touch `cloud/**` run the cloud tests, then build and
  push the image and update the Cloud Run service's image only.
- Provider lock files (`.terraform.lock.hcl`) are committed. After changing
  provider versions, refresh them for both platforms:
  `terraform providers lock -platform=linux_amd64 -platform=windows_amd64`.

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

- The WIF provider accepts tokens only from this repository's three known
  workflows, on `refs/heads/main` or from pull requests. Only `main` runs may
  impersonate the deploy service account; pull requests (whose workflow files
  the PR author controls) get only the read-only plan service account. Fork PRs
  cannot mint tokens at all.
- The Cloud Run service is publicly invokable (`roles/run.invoker` public) by
  design: browsers on the PC and phones call it from arbitrary networks. The
  per-install tokens in the `extraction-api-key` secret, and the pairing-session
  secrets derived from them, are the application-level auth.
- Revoke a single install with `cloud/installs.sh remove <name>`. It stops
  working within about a minute, with no restart; other installs are unaffected.

## Switching model or provider

`infra/variables.tf` exposes `extraction_model`, `model_provider`
(`vertex` | `gemini` | `openai`), and `model_base_url`. Set them in a
`terraform.tfvars` or a plan/apply `-var`, then merge: `Infra apply` redeploys
the env vars on the Cloud Run service. For `model_provider = "openai"`,
Terraform creates a `model-api-key` secret container; seed its value out of
band first (see cloud/README.md) or the deploy will fail. The image itself does
not change.

## Cost guard (one time)

Nothing in Terraform caps model spending. Create a budget with e-mail alerts
on the project's billing account once:

```bash
gcloud billing budgets create --billing-account=<BILLING_ACCOUNT_ID> \
  --display-name="wortkarten" --budget-amount=20 \
  --filter-projects=projects/wortkarten-cloud \
  --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0
```

If an access code leaks, revoke that install (see Security notes) and issue a
new one; the per-install rate limit only slows a single install down.

## Vertex AI location and data residency

`vertex_location` sets the Vertex AI endpoint location for
`model_provider = "vertex"`. **The default is `global`**, because newer Gemini
models (such as the default `extraction_model`) may be served only there. The
global endpoint does **not** keep workbook photos in the EU.

For EU data residency, set `vertex_location = "europe-west3"` (or `""`, which
means the region) together with an `extraction_model` that is served in that
region, e.g. `gemini-2.5-flash`.

## Relay storage (Firestore)

The phone uploads a page photo; the service extracts the cards and keeps the
card text (never the image) in Firestore until the PC tab collects it, for at
most 24 hours. Pairing sessions expire after 30 days without use. Both expire
through TTL policies on `expires_at` (`firestore.tf`); TTL deletion can lag by
up to a day after expiry. `firestore_location` defaults to `eur3`, an EU
multi-region.
