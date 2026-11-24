#!/usr/bin/env bash
# SIA-07 step 1: measure how many API requests prove they came through the Vercel edge.
#
# Read-only: one CloudWatch Logs Insights query over the API access log (`edge_proof` field, written by
# src/common/logging/http-access-log.ts only when EDGE_PROXY_TOKEN is configured on the API). Prints counts
# per state and the share of `valid`. Never prints a token, an address or a request.
#
#   bash infra/scripts/edge-proof-report.sh [hours=24]          (operator session; ENVIRONMENT, AWS_REGION)
#
# Exit 0: `valid` >= THRESHOLD % of the requests that carry the field, and no `mismatch`.
# Exit 2: below the threshold, a mismatch seen, or the field is absent (token not configured on the API).
# Exit 1: the query could not run.
set -uo pipefail

HOURS="${1:-24}"
ENVN="${ENVIRONMENT:-production}"
R="${AWS_REGION:-eu-central-1}"
THRESHOLD="${EDGE_PROOF_THRESHOLD:-95}"
GROUP="/ziyaratech/$ENVN/api"
[[ "$HOURS" =~ ^[0-9]+$ && "$HOURS" -ge 1 && "$HOURS" -le 168 ]] || { echo "hours must be 1..168" >&2; exit 1; }

END=$(date +%s)
START=$((END - HOURS * 3600))
QUERY='filter event = "http.request.completed" | stats count(*) as n by edge_proof'

QID=$(aws logs start-query --region "$R" --log-group-name "$GROUP" --start-time "$START" --end-time "$END" \
  --query-string "$QUERY" --query queryId --output text 2>&1) || { echo "could not start the query: $QID" >&2; exit 1; }

STATUS=""
for _ in $(seq 1 "${EDGE_PROOF_POLLS:-60}"); do
  STATUS=$(aws logs get-query-results --region "$R" --query-id "$QID" --query status --output text 2>/dev/null)
  [[ "$STATUS" == "Complete" || "$STATUS" == "Failed" || "$STATUS" == "Cancelled" || "$STATUS" == "Timeout" ]] && break
  sleep "${EDGE_PROOF_POLL_SECONDS:-2}"
done
[[ "$STATUS" == "Complete" ]] || { echo "query did not complete (status: ${STATUS:-unknown})" >&2; exit 1; }

# Flattened field/value pairs, one per line ("edge_proof\tvalid", "n\t980", ...). A row whose edge_proof is
# null has no edge_proof line, only its "n". (A per-row JMESPath filter returned None on AWS CLI v2 for
# Windows, so the report wrongly said the field was not logged; this form parses the same everywhere.)
ROWS=$(aws logs get-query-results --region "$R" --query-id "$QID" \
  --query 'results[][].[field,value]' --output text) \
  || { echo "could not read the results" >&2; exit 1; }

echo "edge_proof over the last ${HOURS}h ($GROUP):"
awk -v t="$THRESHOLD" '
  { sub(/\r$/, "") }
  $1 == "edge_proof" && NF >= 2 { s = $2; have = 1; next }
  $1 == "n" && NF >= 2 { k = have ? s : "not-logged"; c[k] += $2; total += $2; have = 0 }
  END {
    for (s in c) printf "  %-11s %d\n", s, c[s]
    logged = c["valid"] + c["mismatch"] + c["absent"]
    if (logged == 0) { print "verdict: the API logs no edge_proof field (EDGE_PROXY_TOKEN not configured on the API)"; exit 2 }
    share = 100 * c["valid"] / logged
    printf "valid share: %.1f%% of %d requests that carry the field (threshold %d%%)\n", share, logged, t
    if (c["mismatch"] > 0) { print "verdict: MISMATCH seen: a proxy sends a token that is not the current one (rollout or rotation in progress?)"; exit 2 }
    if (share < t) { print "verdict: BELOW threshold: set EDGE_PROXY_TOKEN on both Vercel projects (absent = no token sent; direct callers such as webhooks and partners also count as absent)"; exit 2 }
    print "verdict: OK: the edge proves itself; the WAF rate rules can be made edge-aware"
  }' <<<"$ROWS"
