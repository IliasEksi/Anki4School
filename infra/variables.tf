variable "project_id" {
  description = "GCP project id that hosts the extraction service."
  type        = string
}

variable "region" {
  description = "Region for Cloud Run, Artifact Registry, and Vertex AI (EU data residency for school workbooks)."
  type        = string
  default     = "europe-west3"
}

variable "github_repo" {
  description = "GitHub repository (owner/name) allowed to authenticate via Workload Identity Federation."
  type        = string
  default     = "IliasEksi/Anki4School"
}

variable "state_bucket" {
  description = "GCS bucket that stores the Terraform remote state of this module."
  type        = string
}

variable "service_name" {
  description = "Cloud Run service name."
  type        = string
  default     = "wortkarten-extraction"
}

variable "extraction_model" {
  description = "Gemini model used by the extraction service."
  type        = string
  default     = "gemini-2.5-flash"
}
