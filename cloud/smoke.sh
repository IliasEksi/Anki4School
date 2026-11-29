#!/usr/bin/env bash
# End-to-end smoke test against a deployed extraction service.
# Verifies the full HTTP contract: healthz + authenticated /extract with a real
# workbook photo, without assuming any specific model provider.
#
# Usage:
#   ./smoke.sh <service-url> <bearer-token> <image-file> [language_pair]
# <service-url> may be the base URL or include /extract.
# Exit codes: 0 = both checks passed, 1 = a check failed (details printed).

set -euo pipefail

URL="${1:?usage: smoke.sh <service-url> <bearer-token> <image-file> [en-de|fr-de]}"
TOKEN="${2:?missing bearer token}"
IMAGE="${3:?missing image file (jpg/png/webp)}"
PAIR="${4:-en-de}"

BASE="${URL%/}"
[[ "$BASE" == */extract ]] || BASE="$BASE"
BASE="${BASE%/extract}"

fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }

[[ -f "$IMAGE" ]] || fail "image file not found: $IMAGE"

echo "== healthz"
HTTP_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/healthz")" || fail "could not reach $BASE/healthz"
[[ "$HTTP_CODE" == "200" ]] || fail "healthz returned $HTTP_CODE"
echo "  ok ($HTTP_CODE)"

echo "== extract ($PAIR)"
TSV="$(curl -sS -w '\n%{http_code}' -X POST "$BASE/extract" \
  -H "Authorization: Bearer $TOKEN" \
  -F "image=@$IMAGE" -F "language_pair=$PAIR" -F "format=tsv")" || fail "request to /extract failed"
HTTP_CODE="${TSV##*$'\n'}"
BODY="${TSV%$'\n'*}"
[[ "$HTTP_CODE" == "200" ]] || fail "/extract returned $HTTP_CODE: $BODY"
echo "$BODY" | grep -q '"tsv"' || fail "response is not the expected JSON object: $BODY"
ROWS="$(echo "$BODY" | sed 's/\\t/\t/g; s/\\n/\n/g' | awk -F'\t' 'NF==2 && NR>1 {n++} END {print n+0}')"
[[ "$ROWS" -gt 0 ]] || fail "extraction returned zero vocabulary rows: $BODY"
echo "  ok (200, $ROWS rows)"
echo "SMOKE OK: service is healthy and extracted $ROWS vocabulary rows."
