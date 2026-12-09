resource "google_cloud_run_v2_service" "extraction" {
  project  = var.project_id
  name     = var.service_name
  location = var.region

  deletion_protection = false

  ingress = "INGRESS_TRAFFIC_ALL"

  template {
    service_account = google_service_account.run.email

    timeout = "240s"

    # Extractions hold a worker for several seconds of model latency, while the
    # PC tab's inbox polls are short. Polls run on the event loop; extractions
    # use the thread pool, so a moderate concurrency still scales out early.
    max_instance_request_concurrency = 40

    scaling {
      max_instance_count = 10
    }

    containers {
      # Placeholder for initial creation only. The deploy workflow updates the
      # image on every push to main; Terraform ignores image changes (see below).
      image = "us-docker.pkg.dev/cloudrun/container/hello:latest"

      resources {
        limits = {
          memory = "1Gi"
        }
      }

      env {
        name  = "GOOGLE_CLOUD_PROJECT"
        value = var.project_id
      }

      env {
        name  = "VERTEX_LOCATION"
        value = var.vertex_location != "" ? var.vertex_location : var.region
      }

      env {
        name  = "EXTRACTION_MODEL"
        value = var.extraction_model
      }

      env {
        name  = "MODEL_PROVIDER"
        value = var.model_provider
      }

      env {
        name  = "THINKING_LEVEL"
        value = var.thinking_level
      }

      env {
        name  = "MEDIA_RESOLUTION"
        value = var.media_resolution
      }

      dynamic "env" {
        for_each = var.model_base_url != "" ? [1] : []
        content {
          name  = "MODEL_BASE_URL"
          value = var.model_base_url
        }
      }

      dynamic "env" {
        for_each = var.model_provider == "openai" ? [1] : []
        content {
          name = "MODEL_API_KEY"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.model_api_key[0].secret_id
              version = "latest"
            }
          }
        }
      }

      # Per-install tokens ("<install-name> <token>" lines), read from a file so
      # cloud/installs.sh can add or revoke installs without a redeploy.
      env {
        name  = "TOKENS_FILE"
        value = "/secrets/tokens"
      }

      volume_mounts {
        name       = "tokens"
        mount_path = "/secrets"
      }

      env {
        name  = "RELAY_STORE"
        value = "firestore"
      }

      env {
        name = "RELAY_SIGNING_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.relay_signing_key.secret_id
            version = "latest"
          }
        }
      }
    }

    volumes {
      name = "tokens"
      secret {
        secret = google_secret_manager_secret.extraction_api_key.secret_id
        items {
          version = "latest"
          path    = "tokens"
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [template[0].containers[0].image]
  }

  depends_on = [google_project_service.enabled, google_firestore_database.relay, google_secret_manager_secret_iam_member.relay_signing_key_run_accessor]
}

# The website, the PC tab and phones call the service from arbitrary networks
# and authenticate in the app (install token, session secrets), so
# unauthenticated invocation at the GCP level is required.
resource "google_cloud_run_v2_service_iam_binding" "extraction_public" {
  project  = google_cloud_run_v2_service.extraction.project
  location = google_cloud_run_v2_service.extraction.location
  name     = google_cloud_run_v2_service.extraction.name
  role     = "roles/run.invoker"
  members  = ["allUsers"]
}
