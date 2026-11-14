#!/usr/bin/env bash
# P2-8 / SEC-05: block HIGH image vulnerabilities, except those on a reviewed, time-boxed allow-list.
# Runs AFTER ecr-scan-gate.sh (which waits for the scan and blocks CRITICAL).
#
#   ecr-high-gate.sh <image-digest> [off|warn|enforce]
#
#   off      (default) does nothing. Turn on with IMAGE_HIGH_GATE=warn first, then enforce.
#   warn     reports non-allow-listed HIGH findings, never blocks.
#   enforce  non-allow-listed HIGH findings block the deploy.
#
# Allow-list: infra/scripts/ecr-high-allowlist.txt (override with HIGH_ALLOWLIST). One entry per line:
#     CVE-2026-12345 | reason | 2026-12-31
# An entry only counts until its expiry date (UTC); an expired or malformed entry is ignored, so a forgotten
# exception turns the gate red again instead of staying silent forever. `#` starts a comment line.
#
# Needs: aws cli v2 and ecr:DescribeImageScanFindings. No jq.
set -uo pipefail

DIGEST="${1:?image digest}"
MODE="${2:-${IMAGE_HIGH_GATE:-off}}"
REPO="${ECR_REPOSITORY:-ziyaratech/backend}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ALLOWLIST="${HIGH_ALLOWLIST:-$HERE/ecr-high-allowlist.txt}"
TODAY="${TODAY_OVERRIDE:-$(date -u +%Y-%m-%d)}"

log() { printf '[high-gate] %s\n' "$*"; }

[[ "$MODE" == "off" ]] && { log "off - not evaluated"; exit 0; }

if ! NAMES="$(aws ecr describe-image-scan-findings --repository-name "$REPO" --image-id "imageDigest=${DIGEST}" \
    --query 'imageScanFindings.findings[?severity==`HIGH`].name' --output text 2>&1)"; then
  log "could not read the scan findings: ${NAMES}"
  [[ "$MODE" == "enforce" ]] && exit 1
  exit 0
fi

# Allowed = ids whose expiry is today or later.
ALLOWED=""
if [[ -f "$ALLOWLIST" ]]; then
  while IFS='|' read -r id _reason expiry; do
    id="$(echo "${id:-}" | tr -d '[:space:]')"
    expiry="$(echo "${expiry:-}" | tr -d '[:space:]')"
    [[ -z "$id" || "$id" == \#* ]] && continue
    if [[ "$expiry" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && ! "$expiry" < "$TODAY" ]]; then
      ALLOWED="$ALLOWED $id"
    else
      log "allow-list entry ${id} is expired or malformed ('${expiry}') - ignored"
    fi
  done < "$ALLOWLIST"
fi

BLOCKING=""
COUNT=0
for n in $NAMES; do
  [[ "$n" == "None" ]] && continue
  COUNT=$((COUNT + 1))
  case " $ALLOWED " in
    *" $n "*) log "HIGH ${n} is allow-listed" ;;
    *) BLOCKING="$BLOCKING $n" ;;
  esac
done

if [[ -z "${BLOCKING// /}" ]]; then
  log "no blocking HIGH findings (${COUNT} HIGH, all allow-listed or none)"
  exit 0
fi

log "HIGH findings not on the allow-list:${BLOCKING}"
if [[ "$MODE" == "enforce" ]]; then
  log "FAIL: fix them, or add a reviewed, dated entry to ${ALLOWLIST##*/} (IMAGE_HIGH_GATE=warn downgrades this)."
  exit 1
fi
log "WARNING: gate=${MODE}, continuing."
exit 0
