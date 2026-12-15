#!/usr/bin/env bash
# Refuse to start a gated job when its GitHub Environment is not protected (readiness finalization
# 2026-12-15). GitHub CREATES a missing environment the first time a job names it, with NO protection
# rules, so `environment: infra-production` alone does not guarantee a reviewer: the first apply would
# run unapproved. This runs in the `preview` job, before the gated job is ever queued.
#
#   bash infra/scripts/require-env-protection.sh <environment>
#
# Passes only when the environment exists and has a required-reviewers rule with at least one
# reviewer. Warns (does not fail) when repository admins may bypass the rule, because the owner is
# both the only admin and the only reviewer today. The hard gate after approval is
# `require-release-approval.sh <environment> --strict` inside the gated job.
#
# Needs: GH_TOKEN (github.token with `actions: read`), GITHUB_REPOSITORY. Uses `gh api`.
set -uo pipefail

ENV_NAME="${1:?usage: require-env-protection.sh <environment>}"
: "${GITHUB_REPOSITORY:?}"

OUT="$(gh api "repos/${GITHUB_REPOSITORY}/environments/${ENV_NAME}" \
  --jq '[([.protection_rules[]? | select(.type == "required_reviewers") | (.reviewers // []) | length] | add // 0), (.can_admins_bypass // true)] | @tsv' 2>&1)"
RC=$?
if [[ $RC -ne 0 ]]; then
  if grep -q "404" <<<"$OUT"; then
    echo "::error::the GitHub environment '${ENV_NAME}' does not exist. GitHub would create it WITHOUT protection on first use, so the change would run unapproved. Create it first: Settings -> Environments -> New environment '${ENV_NAME}' -> Required reviewers. Nothing was changed."
  else
    echo "::error::could not read the protection rules of the '${ENV_NAME}' environment: $(head -c 300 <<<"$OUT")"
  fi
  exit 1
fi

REVIEWERS="$(cut -f1 <<<"$OUT")"
BYPASS="$(cut -f2 <<<"$OUT")"
if ! [[ "$REVIEWERS" =~ ^[0-9]+$ ]] || (( REVIEWERS < 1 )); then
  echo "::error::the '${ENV_NAME}' environment has no required reviewer, so the gated job would run without approval. Add one: Settings -> Environments -> ${ENV_NAME} -> Required reviewers. Nothing was changed."
  exit 1
fi
if [[ "$BYPASS" == "true" ]]; then
  echo "::warning::repository admins can bypass the '${ENV_NAME}' protection rules. Untick 'Allow administrators to bypass configured protection rules' for a gate nobody can skip."
fi
echo "environment '${ENV_NAME}' is protected: ${REVIEWERS} required reviewer(s)."
