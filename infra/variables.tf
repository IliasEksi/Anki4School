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
  description = "Model id the extraction service calls (provider-specific, e.g. gemini-2.5-flash, qwen-vl ids)."
  type        = string
  default     = "gemini-3.5-flash-lite"
}

variable "model_provider" {
  description = "Model provider: 'vertex' (Vertex AI), 'gemini' (Gemini API key), or 'openai' (any OpenAI-compatible endpoint: DashScope, OpenRouter, vLLM, OpenAI)."
  type        = string
  default     = "vertex"

  validation {
    condition     = contains(["vertex", "gemini", "openai"], var.model_provider)
    error_message = "model_provider must be one of: vertex, gemini, openai."
  }
}

variable "model_base_url" {
  description = "Base URL of the OpenAI-compatible endpoint when model_provider = 'openai' (e.g. https://dashscope-intl.aliyuncs.com/compatible-mode/v1)."
  type        = string
  default     = ""
}

variable "vertex_location" {
  description = "Vertex AI location for MODEL_PROVIDER=vertex. Defaults to 'global' so newer models are reachable; the global endpoint does NOT keep workbook photos in the EU. For EU data residency set this to the region (e.g. europe-west3) and pick a model served there. An empty string also means the region."
  type        = string
  default     = "global"
}
