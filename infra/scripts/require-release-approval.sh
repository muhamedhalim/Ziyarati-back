#!/usr/bin/env bash
# SIA-06: prove that a human released this production deploy, instead of trusting a GitHub setting
# the code cannot see (environment protection rules are ignored on private repositories under some
# plans, and visibility changed on 2026-11-22).
#
#   bash infra/scripts/require-release-approval.sh <environment> [--strict]
#
# --strict (Terraform apply, readiness finalization 2026-12-15): ONLY (a) passes. A hand-started run
# without a recorded approval fails, so an apply can never run in an environment whose required-reviewer
# rule is missing (GitHub creates a missing environment on first use WITHOUT any protection).
#
# Passes when EITHER
#   (a) GitHub recorded an APPROVED review of <environment> for THIS workflow run (the required
#       reviewer gate really ran), or
#   (b) the run was started by hand (workflow_dispatch): a deliberate human action, the fallback the
#       audit roadmap prescribes ("dispatch-only") while the reviewer gate cannot be enforced.
# Fails otherwise: a push to master (or any automated event) without an enforced approval never
# reaches production. A REJECTED review always fails.
#
# Needs: GH_TOKEN (the job's github.token with `actions: read`), GITHUB_REPOSITORY, GITHUB_RUN_ID,
# GITHUB_EVENT_NAME. Uses `gh api`.
set -uo pipefail

ENV_NAME="${1:?usage: require-release-approval.sh <environment> [--strict]}"
STRICT=false
[[ "${2:-}" == "--strict" ]] && STRICT=true
: "${GITHUB_REPOSITORY:?}" "${GITHUB_RUN_ID:?}" "${GITHUB_EVENT_NAME:?}"

APPROVALS="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/approvals" \
  --jq "[.[] | select(any(.environments[]?; .name == \"${ENV_NAME}\")) | .state] | join(\",\")" 2>&1)"
RC=$?
if [[ $RC -ne 0 ]]; then
  echo "::error::could not read the approvals of run ${GITHUB_RUN_ID}: $(head -c 300 <<<"$APPROVALS")"
  exit 1
fi

if [[ ",${APPROVALS}," == *",rejected,"* ]]; then
  echo "::error::the ${ENV_NAME} deployment of this run was REJECTED by a reviewer."
  exit 1
fi

if [[ ",${APPROVALS}," == *",approved,"* ]]; then
  echo "release approved: a reviewer approved the ${ENV_NAME} environment for run ${GITHUB_RUN_ID}."
  exit 0
fi

if [[ "$STRICT" == true ]]; then
  echo "::error::no reviewer approval was recorded for the '${ENV_NAME}' environment of run ${GITHUB_RUN_ID}. This step requires one (--strict): configure a required reviewer on '${ENV_NAME}' (Settings -> Environments) and re-run. Nothing was changed."
  exit 1
fi

if [[ "$GITHUB_EVENT_NAME" == "workflow_dispatch" ]]; then
  echo "::warning::no reviewer approval recorded for ${ENV_NAME}; proceeding because this run was started by hand (workflow_dispatch). Configure required reviewers on the '${ENV_NAME}' environment (or a plan that enforces them) to restore the two-step release (SIA-06)."
  exit 0
fi

echo "::error::no reviewer approval was recorded for the '${ENV_NAME}' environment of this ${GITHUB_EVENT_NAME} run, so the required-reviewer gate is NOT enforced. Production is not deployed from an unapproved push. Either configure required reviewers on '${ENV_NAME}' (GitHub plan permitting) or release by hand: Actions -> 'Deploy backend (AWS)' -> Run workflow (SIA-06)."
exit 1
