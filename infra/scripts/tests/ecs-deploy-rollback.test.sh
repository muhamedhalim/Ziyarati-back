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

# 2b. deep_smoke_probe() — extracted and run against a fake curl whose status/body the test controls.
sed -n '/^deep_smoke_probe() {/,/^}/p' "$DEPLOY" > "$TMP/probe.sh"
[[ -s "$TMP/probe.sh" ]] && ok "deep_smoke_probe() exists in ecs-deploy.sh" || { fail "deep_smoke_probe() missing"; exit 1; }
cat > "$TMP/bin/curl" <<'EOF'
#!/usr/bin/env bash
# Fake curl: writes $FAKE_BODY to the -o file and prints $FAKE_CODE (the -w '%{http_code}' value).
out=""
while [[ $# -gt 0 ]]; do case "$1" in -o) out="$2"; shift 2;; *) shift;; esac; done
echo "curl" >> "$CALLS"
[[ -n "$out" ]] && printf '%s' "${FAKE_BODY:-}" > "$out"
printf '%s' "${FAKE_CODE:-200}"
[[ "${FAKE_CODE:-200}" == "000" ]] && exit 7
exit 0
EOF
chmod +x "$TMP/bin/curl"
probe() { # code body name path want [filter] -> sets RC and OUT; $TMP/calls counts attempts
  : > "$TMP/calls"
  OUT="$(PATH="$TMP/bin:$PATH" CALLS="$TMP/calls" FAKE_CODE="$1" FAKE_BODY="$2" DEEP_SMOKE_RETRY_DELAY=0 \
    bash -c 'API_URL=https://api.example.test; log() { printf "%s\n" "$*"; }; source "'"$TMP"'/probe.sh"; deep_smoke_probe "$@"' _ "$3" "$4" "$5" "${6:-}" 2>&1)"
  RC=$?
}
probe 200 '{"plans":[]}' plans /api/v1/public/plans 200 '(.plans // .data.plans) | type == "array"'
[[ "$RC" == "0" && "$(wc -l < "$TMP/calls")" == "1" ]] && ok "probe passes on the first good answer" || { fail "probe happy path (rc $RC)"; echo "$OUT"; }
probe 200 '{"data":{"plans":[]}}' plans /api/v1/public/plans 200 '(.plans // .data.plans) | type == "array"'
[[ "$RC" == "0" ]] && ok "probe accepts the enveloped response shape" || { fail "enveloped shape"; echo "$OUT"; }
probe 500 '{}' plans /api/v1/public/plans 200
[[ "$RC" == "1" && "$(wc -l < "$TMP/calls")" == "3" && "$OUT" == *"got 500"* ]] && ok "a 5xx is retried three times, then fails" || { fail "5xx handling (rc $RC)"; echo "$OUT"; }
probe 200 '{"plans":"nope"}' plans /api/v1/public/plans 200 '(.plans // .data.plans) | type == "array"'
[[ "$RC" == "1" && "$OUT" == *"did not satisfy"* ]] && ok "right status but wrong body fails" || { fail "body check"; echo "$OUT"; }
probe 000 '' plans /api/v1/public/plans 200
[[ "$RC" == "1" && "$OUT" == *"got 000"* ]] && ok "an unreachable endpoint fails" || { fail "unreachable"; echo "$OUT"; }
probe 401 '{"message":"Unauthorized"}' auth /api/v1/auth/me 401
[[ "$RC" == "0" ]] && ok "an anonymous call to an authenticated route must be 401" || { fail "401 expectation"; echo "$OUT"; }
probe 200 '{"id":"u1"}' auth /api/v1/auth/me 401
[[ "$RC" == "1" ]] && ok "a 200 where 401 is required fails (route went public)" || { fail "public route not detected"; echo "$OUT"; }

# 2c. on_rollout_failure() (specs/024 F09): which wait-ecs-rollout.sh exits roll back, and which leave ECS alone.
sed -n '/^on_rollout_failure() {/,/^}/p' "$DEPLOY" > "$TMP/onfail.sh"
[[ -s "$TMP/onfail.sh" ]] && ok "on_rollout_failure() exists in ecs-deploy.sh" || { fail "on_rollout_failure() missing"; exit 1; }
on_fail() { # wait-exit [prev_api prev_worker] -> sets OUT, RC, and $TMP/calls
  : > "$TMP/calls"
  OUT="$(PATH="$TMP/bin:$PATH" CALLS="$TMP/calls" WAIT_RC=0 ROLLBACK_ON_FAILURE="${ROLLBACK_ON_FAILURE:-on}" \
    bash -c 'set -euo pipefail; CLUSTER=zt-production; API_TD="$3"; WORKER_TD="$4"; PREV_API_TD="$1"; PREV_WORKER_TD="$2"
             log() { printf "%s\n" "$*"; }
             source "'"$TMP"'/fn.sh"; source "'"$TMP"'/onfail.sh"; on_rollout_failure "$5"' \
    "$TMP/deploydir/ecs-deploy.sh" "${2:-$PREV_API}" "${3:-$PREV_WRK}" "$NEW_API" "$NEW_WRK" "$1" 2>&1)"
  RC=$?
}
for rc in 12 13; do
  on_fail "$rc"
  [[ "$RC" == "0" && "$OUT" == *"ROLLOUT NOT CONFIRMED (wait exit $rc)"* && "$OUT" == *"ROLLBACK COMPLETE"* ]] \
    && grep -q "update-service.*zt-production-api.*$PREV_API" "$TMP/calls" && grep -q "update-service.*zt-production-worker.*$PREV_WRK" "$TMP/calls" \
    && ok "rollout exit $rc puts both services back on the previous revisions" || { fail "rollout exit $rc did not roll back (rc $RC)"; echo "$OUT"; cat "$TMP/calls"; }
done
for rc in 10 11 64; do
  on_fail "$rc"
  [[ "$RC" == "0" && ! -s "$TMP/calls" ]] && ok "rollout exit $rc makes no AWS call (ECS or another deploy owns the service)" || { fail "rollout exit $rc touched the services (rc $RC)"; cat "$TMP/calls"; }
done
ROLLBACK_ON_FAILURE=off on_fail 12
[[ "$RC" == "0" && ! -s "$TMP/calls" && "$OUT" == *"ROLLBACK_ON_FAILURE is off"* ]] && ok "ROLLBACK_ON_FAILURE=off also disables the timeout rollback" || { fail "off switch on timeout (rc $RC)"; echo "$OUT"; }
on_fail 12 None None
[[ "$RC" == "0" && ! -s "$TMP/calls" && "$OUT" == *"cannot roll back"* ]] && ok "timeout with no captured revision: reported, no AWS call, still returns to the exit 1" || { fail "timeout without previous revision (rc $RC)"; echo "$OUT"; }

# 3. Ordering inside ecs-deploy.sh itself.
line() { grep -n "$1" "$DEPLOY" | head -1 | cut -d: -f1; }
cap="$(line '^PREV_API_TD=')"; upd="$(line 'update-service --cluster "\$CLUSTER" --service "\${CLUSTER}-api" \\$' )"
first_update="$(grep -n 'task-definition "\$API_TD"' "$DEPLOY" | head -1 | cut -d: -f1)"
[[ -n "$cap" && -n "$first_update" && "$cap" -lt "$first_update" ]] && ok "previous revisions are captured BEFORE the services are rolled" || fail "capture must precede update-service (cap=$cap first_update=$first_update)"
wait_line="$(grep -n 'wait-ecs-rollout.sh" "\$CLUSTER" "\${CLUSTER}-api=\${API_TD}"' "$DEPLOY" | head -1 | cut -d: -f1)"
onf_line="$(grep -n '^  on_rollout_failure "\$ROLLOUT_RC"$' "$DEPLOY" | head -1 | cut -d: -f1)"
[[ -n "$wait_line" && -n "$onf_line" && "$cap" -lt "$wait_line" && "$wait_line" -lt "$onf_line" && $((onf_line - wait_line)) -le 4 ]] \
  && grep -q '|| ROLLOUT_RC=\$?' "$DEPLOY" \
  && ok "a failed rollout wait is handed to on_rollout_failure (after the capture), then the deploy exits" || fail "rollout failure not wired (cap=$cap wait=$wait_line on_rollout_failure=$onf_line)"
grep -q 'rollback_services "IMAGE VERIFICATION FAILED"' "$DEPLOY" && ok "image verification failure triggers the rollback" || fail "verify failure not wired"
grep -q 'rollback_services "SMOKE TEST FAILED (readiness)"' "$DEPLOY" && ok "readiness failure triggers the rollback" || fail "readiness failure not wired"
grep -q 'rollback_services "SMOKE TEST FAILED (liveness' "$DEPLOY" && ok "liveness failure triggers the rollback" || fail "liveness failure not wired"
for what in "public plans" "public discovery" "auth guard"; do
  grep -q "rollback_services \"SMOKE TEST FAILED ($what)\"" "$DEPLOY" && ok "deep smoke failure '$what' triggers the rollback" || fail "deep smoke '$what' not wired to the rollback"
done
deep="$(line 'SMOKE TEST FAILED (public plans)')"; ready="$(line 'SMOKE TEST FAILED (readiness)')"; last_good="$(line 'LAST_GOOD_SHA_PARAM:-')"
[[ -n "$deep" && "$ready" -lt "$deep" && "$deep" -lt "$last_good" ]] && ok "deep smoke runs after readiness and before the last-good SHA is recorded" || fail "deep smoke ordering (ready=$ready deep=$deep last_good=$last_good)"
last_good="$(line 'LAST_GOOD_SHA_PARAM:-')"; smoke="$(line 'SMOKE TEST FAILED (readiness)')"
[[ -n "$last_good" && "$smoke" -lt "$last_good" ]] && ok "last-good SHA is recorded only after the smoke test" || fail "last-good SHA ordering"

echo
echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
