#!/usr/bin/env bash
# Manage per-install access tokens for the Wortkarten extraction service.
#
# Each install gets its own token, stored as one "<install-name> <token>"
# line in the extraction-api-key secret. The service re-reads the secret, so no
# redeploy is needed. Every change adds a new secret version and disables the
# previous one, so revoked tokens are not left readable in older versions.
#
# Usage:
#   PROJECT=<gcp-project> ./installs.sh add <install-name>   # prints the access code
#   PROJECT=<gcp-project> ./installs.sh remove <install-name>
#   PROJECT=<gcp-project> ./installs.sh list
#
# Optional: REGION (default europe-west3), SERVICE (wortkarten-extraction),
# SECRET (extraction-api-key). Use install names without personal data,
# e.g. "pc-01" or "kitchen-laptop": they appear in the service logs.

set -euo pipefail

usage() { sed -n '9,13p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

COMMAND="${1:-}"
NAME="${2:-}"
: "${PROJECT:?set PROJECT to the GCP project id}"
REGION="${REGION:-europe-west3}"
SERVICE="${SERVICE:-wortkarten-extraction}"
SECRET="${SECRET:-extraction-api-key}"

current_tokens() {
  # Normalizes today's single bare shared token into the "default <token>" form.
  gcloud secrets versions access latest --secret="$SECRET" --project="$PROJECT" |
    awk 'NF && $1 !~ /^#/ { lines[++n] = $0 } END {
      if (n == 1 && split(lines[1], parts, " ") == 1) print "default " lines[1];
      else for (i = 1; i <= n; i++) print lines[i] }'
}

latest_enabled_version() {
  gcloud secrets versions list "$SECRET" --project="$PROJECT" --filter="state=enabled" \
    --sort-by="~createTime" --limit=1 --format="value(name.basename())"
}

publish() {
  local previous
  previous="$(latest_enabled_version)"
  printf '%s\n' "$1" | gcloud secrets versions add "$SECRET" --project="$PROJECT" --data-file=- >/dev/null
  if [[ -n "$previous" ]]; then
    gcloud secrets versions disable "$previous" --secret="$SECRET" --project="$PROJECT" >/dev/null
  fi
}

require_name() {
  [[ "$NAME" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || { echo "install name must be 1-64 of A-Z a-z 0-9 . _ -" >&2; exit 2; }
}

case "$COMMAND" in
  add)
    require_name
    tokens="$(current_tokens)"
    if awk -v name="$NAME" '$1 == name { found = 1 } END { exit !found }' <<<"$tokens"; then
      echo "install '$NAME' already exists; remove it first to issue a new code" >&2
      exit 1
    fi
    token="$(openssl rand -hex 32)"
    publish "$(printf '%s\n%s %s' "$tokens" "$NAME" "$token" | sed '/^$/d')"
    url="$(gcloud run services describe "$SERVICE" --region="$REGION" --project="$PROJECT" --format='value(status.url)')"
    code="wk1-$(printf '%s %s' "$url" "$token" | base64 | tr -d '\n=' | tr '+/' '-_')"
    echo "Added install '$NAME'. Give this access code to its user (it is shown only once):"
    echo
    echo "  $code"
    echo
    echo "They open the Wortkarten website on their PC and enter it there."
    ;;
  remove)
    require_name
    tokens="$(current_tokens)"
    if ! awk -v name="$NAME" '$1 == name { found = 1 } END { exit !found }' <<<"$tokens"; then
      echo "no install named '$NAME'" >&2
      exit 1
    fi
    remaining="$(awk -v name="$NAME" '$1 != name' <<<"$tokens")"
    if [[ -z "$remaining" ]]; then
      echo "refusing to remove the last install (the service would reject everyone); add another first" >&2
      exit 1
    fi
    publish "$remaining"
    echo "Removed install '$NAME'. Its access code stops working within about a minute."
    ;;
  list)
    current_tokens | awk '{ print $1 }'
    ;;
  *)
    usage
    ;;
esac
