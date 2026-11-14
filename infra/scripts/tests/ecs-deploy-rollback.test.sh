#!/usr/bin/env bash
# Offline test for the P1-8 / CICD-01 rollback in infra/scripts/ecs-deploy.sh.
# It extracts rollback_services() and runs it against a fake `aws` and a stub wait-ecs-rollout.sh, then
# checks the ORDER of the guard rails in the script itself (the services are captured before they are rolled,
# and verify / smoke failures call the rollback). No AWS account needed.
#   bash infra/scripts/tests/ecs-deploy-rollback.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DEPLOY="$HERE/../ecs-deploy.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

pass=0; failn=0
ok()   { pass=$((pass+1)); echo "ok   - $1"; }
fail() { failn=$((failn+1)); echo "FAIL - $1"; }

# 1. Extract the function (from its definition line to the first line that is just "}").
sed -n '/^rollback_services() {/,/^}/p' "$DEPLOY" > "$TMP/fn.sh"
[[ -s "$TMP/fn.sh" ]] && ok "rollback_services() exists in ecs-deploy.sh" || { fail "rollback_services() missing"; exit 1; }

# 2. Fake aws (records update-service calls) and a stub wait script whose exit code the test controls.
mkdir -p "$TMP/bin" "$TMP/deploydir"
cat > "$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$CALLS"
exit 0
EOF
chmod +x "$TMP/bin/aws"
cat > "$TMP/deploydir/wait-ecs-rollout.sh" <<'EOF'
#!/usr/bin/env bash
echo "wait $*" >> "$CALLS"
exit "${WAIT_RC:-0}"
EOF

PREV_API="arn:aws:ecs:eu-central-1:111122223333:task-definition/zt-production-api:41"
PREV_WRK="arn:aws:ecs:eu-central-1:111122223333:task-definition/zt-production-worker:41"
NEW_API="arn:aws:ecs:eu-central-1:111122223333:task-definition/zt-production-api:42"
NEW_WRK="arn:aws:ecs:eu-central-1:111122223333:task-definition/zt-production-worker:42"

run_fn() { # prev_api prev_worker -> sets OUT, RC, and $TMP/calls
  : > "$TMP/calls"
  OUT="$(PATH="$TMP/bin:$PATH" CALLS="$TMP/calls" WAIT_RC="${WAIT_RC:-0}" ROLLBACK_ON_FAILURE="${ROLLBACK_ON_FAILURE:-on}" \
    bash -c 'CLUSTER=zt-production; API_TD="$3"; WORKER_TD="$4"; PREV_API_TD="$1"; PREV_WORKER_TD="$2"
             log() { printf "%s\n" "$*"; }
             source "'"$TMP"'/fn.sh"; rollback_services "TEST FAILURE"' "$TMP/deploydir/ecs-deploy.sh" "$1" "$2" "$NEW_API" "$NEW_WRK" 2>&1)"
  RC=$?
}
# bash -c puts $0 = first arg after the script; positional args start at $1.
run_fn "$PREV_API" "$PREV_WRK"
[[ "$RC" == "0" && "$OUT" == *"ROLLBACK COMPLETE"* ]] && ok "rolls back and reports success" || { fail "rollback success path (rc $RC)"; echo "$OUT"; }
grep -q "update-service.*zt-production-api.*$PREV_API" "$TMP/calls" && grep -q "update-service.*zt-production-worker.*$PREV_WRK" "$TMP/calls" \
  && ok "both services are re-pointed at the previous revisions" || { fail "services not re-pointed"; cat "$TMP/calls"; }

WAIT_RC=10 run_fn "$PREV_API" "$PREV_WRK"
[[ "$OUT" == *"ROLLBACK DID NOT COMPLETE"* ]] && ok "an incomplete rollback is reported loudly" || { fail "incomplete rollback not reported"; echo "$OUT"; }

run_fn "None" "None"
[[ "$RC" == "1" && "$OUT" == *"cannot roll back"* && ! -s "$TMP/calls" ]] && ok "no captured revision: no AWS call, non-zero" || { fail "missing previous revision"; echo "$OUT"; }

run_fn "$NEW_API" "$NEW_WRK"
[[ "$RC" == "1" && "$OUT" == *"nothing to roll back to"* ]] && ok "previous == failed revision: refuses" || { fail "same revision guard"; echo "$OUT"; }

ROLLBACK_ON_FAILURE=off run_fn "$PREV_API" "$PREV_WRK"
[[ "$RC" == "1" && ! -s "$TMP/calls" ]] && ok "ROLLBACK_ON_FAILURE=off touches nothing" || { fail "off switch"; echo "$OUT"; }

# 3. Ordering inside ecs-deploy.sh itself.
line() { grep -n "$1" "$DEPLOY" | head -1 | cut -d: -f1; }
cap="$(line '^PREV_API_TD=')"; upd="$(line 'update-service --cluster "\$CLUSTER" --service "\${CLUSTER}-api" \\$' )"
first_update="$(grep -n 'task-definition "\$API_TD"' "$DEPLOY" | head -1 | cut -d: -f1)"
[[ -n "$cap" && -n "$first_update" && "$cap" -lt "$first_update" ]] && ok "previous revisions are captured BEFORE the services are rolled" || fail "capture must precede update-service (cap=$cap first_update=$first_update)"
grep -q 'rollback_services "IMAGE VERIFICATION FAILED"' "$DEPLOY" && ok "image verification failure triggers the rollback" || fail "verify failure not wired"
grep -q 'rollback_services "SMOKE TEST FAILED (readiness)"' "$DEPLOY" && ok "readiness failure triggers the rollback" || fail "readiness failure not wired"
grep -q 'rollback_services "SMOKE TEST FAILED (liveness' "$DEPLOY" && ok "liveness failure triggers the rollback" || fail "liveness failure not wired"
last_good="$(line 'LAST_GOOD_SHA_PARAM:-')"; smoke="$(line 'SMOKE TEST FAILED (readiness)')"
[[ -n "$last_good" && "$smoke" -lt "$last_good" ]] && ok "last-good SHA is recorded only after the smoke test" || fail "last-good SHA ordering"

echo
echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
