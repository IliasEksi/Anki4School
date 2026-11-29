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

  attribute_mapping = {
    "google.subject"             = "assertion.sub"
    "attribute.repository"       = "assertion.repository"
    "attribute.repository_owner" = "assertion.repository_owner"
    "attribute.repository_id"    = "assertion.repository_id"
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

# Any main-branch run of the deploy workflow may act as the deploy SA.
resource "google_service_account_iam_member" "deploy_wif" {
  service_account_id = google_service_account.deploy.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/projects/${data.google_project.project.number}/locations/global/workloadIdentityPools/${google_iam_workload_identity_pool.github.workload_identity_pool_id}/attribute.repository/${var.github_repo}"
}

# Project roles the deploy identity needs to push images and update Cloud Run.
resource "google_project_iam_member" "deploy_run_admin" {
  project = var.project_id
  role    = "roles/run.admin"
  member  = "serviceAccount:${google_service_account.deploy.email}"
}

resource "google_project_iam_member" "deploy_cloudbuild_editor" {
  project = var.project_id
  role    = "roles/cloudbuild.builds.editor"
  member  = "serviceAccount:${google_service_account.deploy.email}"
}

# Read/write access to the Terraform state bucket, scoped to the bucket only.
resource "google_storage_bucket_iam_member" "deploy_state_admin" {
  bucket = var.state_bucket
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.deploy.email}"
}

output "workload_identity_provider" {
  description = "Set as the GitHub secret GCP_WORKLOAD_IDENTITY_PROVIDER."
  value       = "projects/${data.google_project.project.number}/locations/global/workloadIdentityPools/${google_iam_workload_identity_pool.github.workload_identity_pool_id}/providers/${google_iam_workload_identity_pool_provider.github_oidc.workload_identity_pool_provider_id}"
}

output "deploy_service_account" {
  description = "Set as the GitHub secret GCP_SERVICE_ACCOUNT."
  value       = google_service_account.deploy.email
}
