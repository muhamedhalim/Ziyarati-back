#!/usr/bin/env bash
# SIA-06 step 3: alert when a deploy-gate repository variable is set to a downgrading value.
#
# deploy-aws.yml already ignores these on push deploys (they are honoured only on a manual run), so a
# downgrade is not exploitable through a push. It is still a signal someone (or a stolen session) changed
# a security control, and it weakens the next manual run. Values are plain settings, never secrets.
#
# Inputs (environment, filled by the workflow from `vars.*`): SECURITY_SCAN_GATE, IMAGE_HIGH_GATE,
# ALLOW_CRITICAL_IMAGE_FINDINGS. Unset = the safe default.
# Exit 0 = every gate at its safe value; 2 = at least one downgraded (listed on stdout).
set -uo pipefail

downgraded=()
check() { # name value safe-values...
  local name="$1" value="$2"; shift 2
  for ok in "" "$@"; do [[ "$value" == "$ok" ]] && return 0; done
  downgraded+=("$name=$value (safe: ${*:-unset})")
}

check SECURITY_SCAN_GATE            "${SECURITY_SCAN_GATE:-}"            enforce
check IMAGE_HIGH_GATE               "${IMAGE_HIGH_GATE:-}"               enforce
check ALLOW_CRITICAL_IMAGE_FINDINGS "${ALLOW_CRITICAL_IMAGE_FINDINGS:-}" false

if [[ ${#downgraded[@]} -eq 0 ]]; then
  echo "deploy gates: all at their safe values"
  exit 0
fi
echo "deploy gates DOWNGRADED by repository variable:"
printf '  - %s\n' "${downgraded[@]}"
echo "These apply only to manually dispatched deploys (push deploys always enforce). If the change was"
echo "not intended, reset the variable (Settings > Secrets and variables > Actions > Variables) and"
echo "review the repository audit log for who changed it."
exit 2
