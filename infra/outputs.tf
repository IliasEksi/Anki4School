output "service_url" {
  description = "Public URL of the extraction service (set as EXTRACTION_API_URL on the bridge)."
  value       = google_cloud_run_v2_service.extraction.uri
}

output "run_service_account_email" {
  value = google_service_account.run.email
}

output "deploy_service_account_email" {
  value = data.google_service_account.deploy.email
}

output "artifact_registry_image_prefix" {
  description = "Push extraction service images to this prefix (append :<tag>)."
  value       = "${google_artifact_registry_repository.images.location}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.images.repository_id}/wortkarten-extraction"
}
