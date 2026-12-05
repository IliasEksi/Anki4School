# One-time bootstrap for the Wortkarten Terraform layer.
#
# Applied ONCE from a local machine with owner credentials
# (gcloud auth application-default login). It creates only what CI needs
# in order to authenticate and read/write remote state:
#   - the Workload Identity pool + GitHub OIDC provider
#   - the deploy service account and its WIF binding + project roles
#   - deploy access to the Terraform state bucket
#
# It uses LOCAL state: keep terraform.tfstate* safe and never commit them.
# After the first successful `terraform apply` of the main module from CI,
# this directory is never touched again.

terraform {
  required_version = ">= 1.9"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

provider "google" {
  project = var.project_id
}

variable "project_id" {
  type = string
}

variable "github_repo" {
  type    = string
  default = "IliasEksi/Anki4School"
}

variable "state_bucket" {
  description = "GCS bucket that stores the main module's Terraform state."
  type        = string
}

data "google_project" "project" {}

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "github-pool"
  display_name              = "GitHub Actions"
}

# Restricted to the three known workflows of this repository: deploys and
# applies must come from the main branch, plans may also come from
# within-repo pull requests. Fork PRs and arbitrary branches cannot mint
# tokens.
resource "google_iam_workload_identity_pool_provider" "github_oidc" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"

  # attribute.trusted separates main-branch runs (may use the deploy SA) from
  # everything else, e.g. pull requests, whose workflow files the PR author
  # controls (may only use the read-only plan SA).
  attribute_mapping = {
    "google.subject"             = "assertion.sub"
    "attribute.repository"       = "assertion.repository"
    "attribute.repository_owner" = "assertion.repository_owner"
    "attribute.repository_id"    = "assertion.repository_id"
    "attribute.trusted"          = "assertion.ref == 'refs/heads/main' ? 'main' : 'untrusted'"
  }

  attribute_condition = "assertion.repository == '${var.github_repo}' && (assertion.workflow == 'Deploy cloud service' || assertion.workflow == 'Infra apply' || assertion.workflow == 'Infra plan') && (assertion.ref == 'refs/heads/main' || assertion.event_name == 'pull_request')"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account" "deploy" {
  account_id   = "wortkarten-deploy"
  display_name = "Wortkarten CI deploy identity"
}

locals {
  pool_principal_prefix = "principalSet://iam.googleapis.com/projects/${data.google_project.project.number}/locations/global/workloadIdentityPools/${google_iam_workload_identity_pool.github.workload_identity_pool_id}"

  # Everything the main module (infra/) creates or updates when CI applies it.
  deploy_roles = toset([
    "roles/run.admin",                       # Cloud Run service + image updates
    "roles/iam.serviceAccountAdmin",         # runtime SA and its actAs binding
    "roles/resourcemanager.projectIamAdmin", # project IAM members (aiplatform.user)
    "roles/secretmanager.admin",             # secret containers and accessor bindings
    "roles/artifactregistry.admin",          # image repository and its IAM
    "roles/serviceusage.serviceUsageAdmin",  # enabling APIs
    "roles/iam.workloadIdentityPoolViewer",  # data source for the WIF pool
    "roles/datastore.owner",                 # Firestore relay database and TTL policies
  ])
}

# Only main-branch runs (deploy, infra apply) may act as the deploy SA.
resource "google_service_account_iam_member" "deploy_wif" {
  service_account_id = google_service_account.deploy.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.pool_principal_prefix}/attribute.trusted/main"
}

resource "google_project_iam_member" "deploy_roles" {
  for_each = local.deploy_roles
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.deploy.email}"
}

# Keep the existing run.admin binding in place instead of recreating it.
moved {
  from = google_project_iam_member.deploy_run_admin
  to   = google_project_iam_member.deploy_roles["roles/run.admin"]
}

# Read/write access to the Terraform state bucket, scoped to the bucket only.
resource "google_storage_bucket_iam_member" "deploy_state_admin" {
  bucket = var.state_bucket
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.deploy.email}"
}

# Read-only identity for `terraform plan` on pull requests. Any run the
# provider condition admits (including PR branches) may use it; it can read
# but not change the project, and plans run with -lock=false.
resource "google_service_account" "plan" {
  account_id   = "wortkarten-plan"
  display_name = "Wortkarten CI plan identity (read-only)"
}

resource "google_service_account_iam_member" "plan_wif" {
  service_account_id = google_service_account.plan.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.pool_principal_prefix}/attribute.repository/${var.github_repo}"
}

resource "google_project_iam_member" "plan_roles" {
  for_each = toset(["roles/viewer", "roles/iam.securityReviewer"])
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.plan.email}"
}

resource "google_storage_bucket_iam_member" "plan_state_reader" {
  bucket = var.state_bucket
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.plan.email}"
}

output "workload_identity_provider" {
  description = "Set as the GitHub secret GCP_WORKLOAD_IDENTITY_PROVIDER."
  value       = "projects/${data.google_project.project.number}/locations/global/workloadIdentityPools/${google_iam_workload_identity_pool.github.workload_identity_pool_id}/providers/${google_iam_workload_identity_pool_provider.github_oidc.workload_identity_pool_provider_id}"
}

output "deploy_service_account" {
  description = "Set as the GitHub secret GCP_SERVICE_ACCOUNT."
  value       = google_service_account.deploy.email
}

output "plan_service_account" {
  description = "Set as the GitHub secret GCP_PLAN_SERVICE_ACCOUNT."
  value       = google_service_account.plan.email
}
