resource "google_artifact_registry_repository" "images" {
  project       = var.project_id
  location      = var.region
  repository_id = "cloud-run-source"
  description   = "Wortkarten cloud service images"
  format        = "DOCKER"

  depends_on = [google_project_service.enabled]
}

data "google_project" "project" {}

# Cloud Build pushes images: both the service agent and the per-project build account.
resource "google_artifact_registry_repository_iam_member" "cloudbuild_service_agent" {
  project    = google_artifact_registry_repository.images.project
  location   = google_artifact_registry_repository.images.location
  repository = google_artifact_registry_repository.images.name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:service-${data.google_project.project.number}@gcp-sa-cloudbuild.iam.gserviceaccount.com"
}

resource "google_artifact_registry_repository_iam_member" "cloudbuild_account" {
  project    = google_artifact_registry_repository.images.project
  location   = google_artifact_registry_repository.images.location
  repository = google_artifact_registry_repository.images.name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${data.google_project.project.number}@cloudbuild.gserviceaccount.com"
}

# The CI deploy identity (created by infra/bootstrap) pushes images from GitHub Actions.
resource "google_artifact_registry_repository_iam_member" "deploy_writer" {
  project    = google_artifact_registry_repository.images.project
  location   = google_artifact_registry_repository.images.location
  repository = google_artifact_registry_repository.images.name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${data.google_service_account.deploy.email}"
}


