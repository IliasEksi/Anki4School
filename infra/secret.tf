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

# Optional API key for OpenAI-compatible model providers (MODEL_PROVIDER=openai).
# The value is created out of band, like the bearer token above.
resource "google_secret_manager_secret" "model_api_key" {
  count     = var.model_provider == "openai" ? 1 : 0
  project   = var.project_id
  secret_id = "model-api-key"
  labels    = { service = var.service_name }

  replication {
    auto {}
  }

  depends_on = [google_project_service.enabled]
}

resource "google_secret_manager_secret_iam_member" "model_api_key_run_accessor" {
  count     = var.model_provider == "openai" ? 1 : 0
  project   = google_secret_manager_secret.model_api_key[0].project
  secret_id = google_secret_manager_secret.model_api_key[0].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.run.email}"
}

# Key that signs the relay's pairing secrets (see cloud/relay.py). Like the
# tokens, the value is created out of band and never stored in Terraform state.
# Replacing it unpairs every PC tab and phone.
resource "google_secret_manager_secret" "relay_signing_key" {
  project   = var.project_id
  secret_id = "relay-signing-key"
  labels    = { service = var.service_name }

  replication {
    auto {}
  }

  depends_on = [google_project_service.enabled]
}

# The secret was created (with its first version) before this resource existed,
# so Cloud Run never references a secret without a value. See infra/README.md.
import {
  to = google_secret_manager_secret.relay_signing_key
  id = "projects/${var.project_id}/secrets/relay-signing-key"
}

resource "google_secret_manager_secret_iam_member" "relay_signing_key_run_accessor" {
  project   = google_secret_manager_secret.relay_signing_key.project
  secret_id = google_secret_manager_secret.relay_signing_key.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.run.email}"
}
