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
  default     = "gemini-3.8-flash"
}

variable "thinking_level" {
  description = "Gemini 3 thinking level for vertex/gemini providers: minimal, low, medium, high, or '' for the model's default (needed for models without thinking levels). Flash-Lite defaults to minimal, which is too little to read page layouts reliably."
  type        = string
  default     = "medium"

  validation {
    condition     = contains(["", "minimal", "low", "medium", "high"], var.thinking_level)
    error_message = "thinking_level must be one of: '', minimal, low, medium, high."
  }
}

variable "media_resolution" {
  description = "Image resolution the Gemini model reads the photo at (vertex/gemini providers): low, medium, high, or '' for the model's default."
  type        = string
  default     = "high"

  validation {
    condition     = contains(["", "low", "medium", "high"], var.media_resolution)
    error_message = "media_resolution must be one of: '', low, medium, high."
  }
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

variable "firestore_location" {
  description = "Firestore location for the relay that holds extracted card text (never images) between the phone and the PC tab, for at most 24 hours. 'eur3' is a multi-region inside the EU."
  type        = string
  default     = "eur3"
}
