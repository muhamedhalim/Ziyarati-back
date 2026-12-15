#!/usr/bin/env bash
# Offline test for predeploy_gate() in infra/scripts/ecs-deploy.sh (readiness finalization 2026-12-15).
#   bash infra/scripts/tests/ecs-deploy-predeploy-gate.test.sh
# Production must decide about the pre-migration recovery point: unset refuses, off is a visible opt-out.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DEPLOY="$HERE/../ecs-deploy.sh"
WF="$HERE/../../../.github/workflows/deploy-aws.yml"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
pass=0; failn=0
ok()   { pass=$((pass+1)); echo "ok   - $1"; }
fail() { failn=$((failn+1)); echo "FAIL - $1"; }

sed -n '/^predeploy_gate() {/,/^}/p' "$DEPLOY" > "$TMP/fn.sh"
[[ -s "$TMP/fn.sh" ]] && ok "predeploy_gate() exists" || { fail "predeploy_gate() missing"; exit 1; }

gate() { # want-exit want-stdout needle env value
  local want="$1" wout="$2" needle="$3" env="$4" value="$5"
  : > "$TMP/summary"
  OUT="$(GITHUB_STEP_SUMMARY="$TMP/summary" bash -c 'set -euo pipefail; source "$1"; predeploy_gate "$2" "$3"' _ "$TMP/fn.sh" "$env" "$value" 2>"$TMP/err")"; RC=$?
  ERR="$(cat "$TMP/err" "$TMP/summary")"
  if [[ "$RC" == "$want" && "$OUT" == "$wout" && "$ERR" == *"$needle"* ]]; then ok "$env / '$value' -> ${wout:-refused}"
  else fail "$env / '$value' (exit $RC out '$OUT', wanted $want '$wout' / '$needle'): $ERR"; fi
}
gate 0 take ""                         production on
gate 0 skip "WITHOUT a pre-migration"  production off
gate 1 ""   "is not set for production" production unset
gate 1 ""   "is not set for production" production ""
gate 1 ""   "must be on or off"        production yes
gate 0 skip ""                         staging    unset
gate 0 take ""                         staging    on
# The off opt-out must reach the run summary.
: > "$TMP/summary"; GITHUB_STEP_SUMMARY="$TMP/summary" bash -c 'source "$1"; predeploy_gate production off' _ "$TMP/fn.sh" >/dev/null 2>&1
grep -q "no pre-migration recovery point" "$TMP/summary" && ok "off is recorded in the run summary" || fail "off not recorded in the run summary"

# Ordering: the gate runs before any task definition is registered and before the migrate task.
line() { grep -n "$1" "$DEPLOY" | head -1 | cut -d: -f1; }
g="$(line '^PREDEPLOY_MODE=')"; r="$(line '^MIGRATE_TD=')"; m="$(line 'aws ecs run-task --cluster')"
[[ -n "$g" && -n "$r" && -n "$m" && "$g" -lt "$r" && "$r" -lt "$m" ]] && ok "gate -> register -> migrate order" || fail "order (gate=$g register=$r migrate=$m)"

# The workflow passes "unset" (not "off") when the repository variable is missing.
grep -q "PREDEPLOY_RECOVERY_POINT: \${{ vars.PREDEPLOY_RECOVERY_POINT || 'unset' }}" "$WF" && ok "deploy-aws.yml maps a missing variable to unset" || fail "deploy-aws.yml still defaults to off"

echo; echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
