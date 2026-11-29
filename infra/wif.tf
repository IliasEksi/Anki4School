# The Workload Identity pool, its GitHub OIDC provider, and the deploy service
# account are created once by infra/bootstrap (they must exist before CI can
# authenticate). This module only references them.

data "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "github-pool"
}

output "workload_identity_provider" {
  description = "WIF provider resource for google-github-actions/auth."
  value       = "projects/${data.google_project.project.number}/locations/global/workloadIdentityPools/${data.google_iam_workload_identity_pool.github.workload_identity_pool_id}/providers/github-oidc"
}
