#!/usr/bin/env bash
# End-to-end smoke test against a deployed extraction service.
# Verifies the full HTTP contract: /health + authenticated /extract with a real
# page photo, without assuming any specific model provider.
#
# Usage:
#   ./smoke.sh <service-url> <bearer-token> <image-file>[,<image-file>...] [<language-pair>] [vocabulary|textbook]
# Several comma-separated images are sent as consecutive pages of one request.
# <language-pair> is <learned>-<translation>: en-de (default), fr-de, ru-de, fr-en, ru-en.
# vocabulary (default) reads a vocabulary list; textbook picks the words a
# language textbook page teaches.
# <service-url> may be the base URL or include /extract.
# Exit codes: 0 = both checks passed, 1 = a check failed (details printed).

set -euo pipefail

URL="${1:?usage: smoke.sh <service-url> <bearer-token> <image-file>[,<image-file>...] [<language-pair>] [vocabulary|textbook]}"
TOKEN="${2:?missing bearer token}"
IMAGES="${3:?missing image file (jpg/png/webp)}"
PAIR="${4:-en-de}"
CARD_TYPE="${5:-vocabulary}"

BASE="${URL%/}"
[[ "$BASE" == */extract ]] || BASE="$BASE"
BASE="${BASE%/extract}"

fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }

IMAGE_FIELDS=()
IFS=',' read -ra IMAGE_LIST <<< "$IMAGES"
for IMAGE in "${IMAGE_LIST[@]}"; do
  [[ -f "$IMAGE" ]] || fail "image file not found: $IMAGE"
  IMAGE_FIELDS+=(-F "image=@$IMAGE")
done

echo "== health"
HTTP_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/health")" || fail "could not reach $BASE/health"
[[ "$HTTP_CODE" == "200" ]] || fail "health returned $HTTP_CODE"
echo "  ok ($HTTP_CODE)"

CARD_FIELDS=(-F "card_type=$CARD_TYPE" -F "language_pair=$PAIR")

echo "== extract ($PAIR, $CARD_TYPE, ${#IMAGE_LIST[@]} page(s))"
TSV="$(curl -sS -w '\n%{http_code}' -X POST "$BASE/extract" \
  -H "Authorization: Bearer $TOKEN" \
  "${IMAGE_FIELDS[@]}" "${CARD_FIELDS[@]}" -F "format=tsv")" || fail "request to /extract failed"
HTTP_CODE="${TSV##*$'\n'}"
BODY="${TSV%$'\n'*}"
[[ "$HTTP_CODE" == "200" ]] || fail "/extract returned $HTTP_CODE: $BODY"
echo "$BODY" | grep -q '"tsv"' || fail "response is not the expected JSON object: $BODY"
ROWS="$(echo "$BODY" | sed 's/\\t/\t/g; s/\\n/\n/g' | awk -F'\t' 'NF==2 && NR>1 {n++} END {print n+0}')"
[[ "$ROWS" -gt 0 ]] || fail "extraction returned zero card rows: $BODY"
echo "  ok (200, $ROWS rows)"
echo "SMOKE OK: service is healthy and extracted $ROWS card rows."
