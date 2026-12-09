#!/usr/bin/env bash
# Look up the service's extraction records in Cloud Logging. Every model call
# logs one record (event=extraction): install, language pair, page kind,
# model settings, tokens, finish reason, outcome and the model's answer
# (never the photos). Failed scans show "Ref: <id>" in the app.
#
# Usage:
#   PROJECT=<gcp-project> ./logs.sh <ref>         # the full record of one scan
#   PROJECT=<gcp-project> ./logs.sh recent [n]    # last n scans, one line each (default 20)
#   PROJECT=<gcp-project> ./logs.sh failures [n]  # last n scans that did not end "ok"
#
# Optional: SERVICE (default wortkarten-extraction), FRESHNESS (default 30d).

set -euo pipefail

usage() { sed -n '7,10p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

: "${PROJECT:?set PROJECT to the GCP project id}"
SERVICE="${SERVICE:-wortkarten-extraction}"
FRESHNESS="${FRESHNESS:-30d}"
BASE="resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"$SERVICE\" AND jsonPayload.event=\"extraction\""
LINE='table[box](timestamp.date("%Y-%m-%d %H:%M:%S"),jsonPayload.request_id:label=REF,jsonPayload.outcome,jsonPayload.install,jsonPayload.card_type,jsonPayload.language_pair:label=PAIR,jsonPayload.pages,jsonPayload.rows,jsonPayload.tokens_in:label=IN,jsonPayload.tokens_out:label=OUT,jsonPayload.tokens_thinking:label=THINK,jsonPayload.seconds:label=SEC)'

read_logs() { gcloud logging read "$1" --project "$PROJECT" --freshness "$FRESHNESS" --limit "$2" --format "$3"; }

case "${1:-}" in
  recent) read_logs "$BASE" "${2:-20}" "$LINE" ;;
  failures) read_logs "$BASE AND NOT jsonPayload.outcome=\"ok\"" "${2:-20}" "$LINE" ;;
  ""|-h|--help) usage ;;
  *) read_logs "$BASE AND jsonPayload.request_id=\"$1\"" 5 "yaml(timestamp,jsonPayload)" ;;
esac
