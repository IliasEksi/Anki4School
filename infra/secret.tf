resource "google_secret_manager_secret" "extraction_api_key" {
  project   = var.project_id
  secret_id = "extraction-api-key"
  labels    = { service = var.service_name }

  replication {
    auto {}
  }

  depends_on = [google_project_service.enabled]
}

# The secret VALUE is created out of band (see infra/README.md) and is never
# stored in Terraform state. Terraform only owns the secret container and access.
resource "google_secret_manager_secret_iam_member" "run_accessor" {
  project   = google_secret_manager_secret.extraction_api_key.project
  secret_id = google_secret_manager_secret.extraction_api_key.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.run.email}"
}
