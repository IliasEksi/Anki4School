# Relay between the phone and the PC tab: pairing sessions and pending scans
# (extracted card text only; images are never stored). Documents carry an
# expires_at timestamp that the TTL policies below delete automatically.
resource "google_firestore_database" "relay" {
  project     = var.project_id
  name        = "(default)"
  location_id = var.firestore_location
  type        = "FIRESTORE_NATIVE"

  deletion_policy = "ABANDON"

  depends_on = [google_project_service.enabled]
}

resource "google_firestore_field" "sessions_ttl" {
  project    = var.project_id
  database   = google_firestore_database.relay.name
  collection = "sessions"
  field      = "expires_at"

  ttl_config {}

  # TTL fields need no single-field index.
  index_config {}
}

resource "google_firestore_field" "scans_ttl" {
  project    = var.project_id
  database   = google_firestore_database.relay.name
  collection = "scans"
  field      = "expires_at"

  ttl_config {}

  index_config {}
}
