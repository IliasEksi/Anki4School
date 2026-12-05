resource "google_service_account" "run" {
  account_id   = "wortkarten-run"
  display_name = "Wortkarten Cloud Run runtime identity"
}

resource "google_project_iam_member" "run_aiplatform" {
  project = var.project_id
  role    = "roles/aiplatform.user"
  member  = "serviceAccount:${google_service_account.run.email}"
}

# The relay keeps pairing sessions and pending scans in Firestore.
resource "google_project_iam_member" "run_datastore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.run.email}"
}

# The CI deploy identity (created by infra/bootstrap) may act as the run SA
# so it can attach it to the Cloud Run service.
data "google_service_account" "deploy" {
  account_id = "wortkarten-deploy"
}

resource "google_service_account_iam_member" "deploy_act_as_run" {
  service_account_id = google_service_account.run.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${data.google_service_account.deploy.email}"
}
