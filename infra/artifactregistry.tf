resource "google_artifact_registry_repository" "images" {
  project       = var.project_id
  location      = var.region
  repository_id = "cloud-run-source"
  description   = "Wortkarten cloud service images"
  format        = "DOCKER"

  depends_on = [google_project_service.enabled]
}

data "google_project" "project" {}

# The CI deploy identity (created by infra/bootstrap) pushes images from GitHub
# Actions. Images are built with plain docker in CI, so no Cloud Build grants.
resource "google_artifact_registry_repository_iam_member" "deploy_writer" {
  project    = google_artifact_registry_repository.images.project
  location   = google_artifact_registry_repository.images.location
  repository = google_artifact_registry_repository.images.name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${data.google_service_account.deploy.email}"
}
