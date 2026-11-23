#!/usr/bin/env bash
# SIA-07: make the CI Terraform jobs edge-aware without giving them the application secret.
#
#   bash infra/scripts/edge-token-tfvar.sh <environment>
#
# Reads zt/<environment>/edge-proxy-token (a WAF-only copy of EDGE_PROXY_TOKEN; the plan role may
# read this one secret and nothing else of the app) and exports it as TF_VAR_edge_proxy_token for
# the later steps of the job, masked in the log. The value is never printed.
#
# Outcomes (the SAME in the preview and the apply job, so their plans stay identical):
#   value present            -> exported; the WAF rate rules become edge-aware.
#   secret or value missing  -> nothing exported, a warning; the WAF stays header-blind (the
#                               pre-SIA-07 behaviour). Not an error: the secret is filled by hand.
#   any other failure        -> exit 1 (AccessDenied, throttling, network): never guess.
set -uo pipefail

ENV_NAME="${1:?usage: edge-token-tfvar.sh <environment>}"
SECRET_ID="zt/${ENV_NAME}/edge-proxy-token"
OUT_FILE="${GITHUB_ENV:-/dev/null}"

ERR="$(mktemp)"
trap 'rm -f "$ERR"' EXIT

VALUE="$(aws secretsmanager get-secret-value --secret-id "$SECRET_ID" --query SecretString --output text 2>"$ERR")"
RC=$?

if [[ $RC -ne 0 ]]; then
  if grep -q 'ResourceNotFoundException' "$ERR"; then
    echo "::warning::${SECRET_ID} has no value yet: the WAF stays header-blind (SIA-07). Put the EDGE_PROXY_TOKEN value there to make it edge-aware."
    exit 0
  fi
  echo "::error::could not read ${SECRET_ID} (not a missing value): $(head -c 300 "$ERR" | tr -d '\r')"
  exit 1
fi

if [[ -z "$VALUE" || "$VALUE" == "None" ]]; then
  echo "::warning::${SECRET_ID} is empty: the WAF stays header-blind (SIA-07)."
  exit 0
fi

if [[ ${#VALUE} -lt 32 ]]; then
  # Same floor as the WAF module's validation; fail here with a clear message instead.
  echo "::error::${SECRET_ID} is shorter than 32 characters; refusing to use it."
  exit 1
fi

echo "::add-mask::${VALUE}"
echo "TF_VAR_edge_proxy_token=${VALUE}" >> "$OUT_FILE"
echo "edge proxy token loaded from ${SECRET_ID} (masked); the WAF plan is edge-aware."
