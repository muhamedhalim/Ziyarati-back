#!/usr/bin/env bash
# P1-8 / CICD-04: a production deploy must not go out while the security scan (CodeQL, Trivy, gitleaks history,
# SBOM; .github/workflows/security-scan.yml) of THE SAME COMMIT is red or still running.
#
#   require-security-scan.sh <commit-sha>
#
# security-scan.yml runs on its own on every push to master, so this only READS its result through the GitHub
# API (needs `actions: read` on the deploy job and GH_TOKEN, GH_REPO in the environment). It polls, bounded.
#
# SECURITY_SCAN_GATE   enforce (default) | warn   (warn reports the problem but never blocks)
# SECURITY_SCAN_TIMEOUT_SECONDS   default 1800
# SECURITY_SCAN_POLL_SECONDS      default 30
#
# Exit: 0 ok (or warn), 10 the scan failed, 12 no finished scan within the deadline, 13 the API gave no answer.
set -uo pipefail

SHA="${1:?commit sha}"
MODE="${SECURITY_SCAN_GATE:-enforce}"
TIMEOUT="${SECURITY_SCAN_TIMEOUT_SECONDS:-1800}"
POLL="${SECURITY_SCAN_POLL_SECONDS:-30}"
WORKFLOW="${SECURITY_SCAN_WORKFLOW:-security-scan.yml}"

log() { printf '[security-scan] %s\n' "$*"; }
finish() { # code message
  if [[ "$MODE" == "warn" && "$1" != "0" ]]; then
    log "WARN (gate is in warn mode, not blocking): $2"
    exit 0
  fi
  [[ "$1" == "0" ]] && log "$2" || log "BLOCKED: $2"
  exit "$1"
}

deadline=$(( $(date +%s) + TIMEOUT ))
api_errors=0
while :; do
  if ! RUNS="$(gh run list --workflow "$WORKFLOW" --commit "$SHA" --json status,conclusion,event --limit 10 2>/dev/null)"; then
    api_errors=$((api_errors + 1))
    if (( api_errors >= 5 )); then finish 13 "the GitHub API gave no usable answer 5 times in a row"; fi
  else
    api_errors=0
    # A scan that finished green for this commit is enough, whatever else is running.
    if [[ "$(jq '[.[] | select(.status == "completed" and .conclusion == "success")] | length' <<<"$RUNS")" -gt 0 ]]; then
      finish 0 "security scan for ${SHA:0:12} succeeded"
    fi
    pending="$(jq '[.[] | select(.status != "completed")] | length' <<<"$RUNS")"
    failed="$(jq '[.[] | select(.status == "completed" and .conclusion != "success")] | length' <<<"$RUNS")"
    if [[ "$pending" == "0" && "$failed" -gt 0 ]]; then
      finish 10 "the security scan for ${SHA:0:12} finished red; open the run, fix or triage, re-run, then deploy"
    fi
  fi
  if (( $(date +%s) >= deadline )); then
    finish 12 "no finished security scan for ${SHA:0:12} within ${TIMEOUT}s"
  fi
  sleep "$POLL"
done
