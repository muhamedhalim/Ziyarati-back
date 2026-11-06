#!/usr/bin/env bash
# Offline test for infra/scripts/predeploy-recovery-point.sh and its wiring in ecs-deploy.sh. A fake `aws`
# replays scripted answers, so it needs no AWS account.
#   bash infra/scripts/tests/predeploy-recovery-point.test.sh
# CI: executed by .github/workflows/terraform.yml (static job).
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../predeploy-recovery-point.sh"
DEPLOY="$HERE/../ecs-deploy.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

VAULT="zt-production-primary"
RDS="arn:aws:rds:eu-central-1:111122223333:db:zt-production-pg"
ROLE="arn:aws:iam::111122223333:role/zt-production-backup"

# Fake aws. start-backup-job prints $FAKE/start (or fails when it holds ERR) and records its arguments.
# describe-backup-job poll N consumes line N of $FAKE/states, the last line repeats; ERR = AWS error.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *"backup start-backup-job"* ]]; then
  echo "$*" > "$FAKE/start.args"
  if [[ "$(cat "$FAKE/start")" == ERR ]]; then echo "An error occurred (AccessDeniedException)" >&2; exit 254; fi
  cat "$FAKE/start"; exit 0
fi
if [[ "$*" == *"backup describe-backup-job"* ]]; then
  n=$(( $(cat "$FAKE/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FAKE/count"
  line="$(awk -v n="$n" '{a[NR]=$0} END{ if (n>NR) n=NR; print a[n] }' "$FAKE/states")"
  if [[ "$line" == ERR ]]; then echo "An error occurred (ThrottlingException)" >&2; exit 254; fi
  echo "$line"; exit 0
fi
echo "fake aws: unhandled: $*" >&2; exit 99
EOF
chmod +x "$TMP/bin/aws"

pass=0; failn=0; OUT=""; RC=0
reset() {
  FAKE="$TMP/fake"; rm -rf "$FAKE"; mkdir -p "$FAKE"; export FAKE
  export PREDEPLOY_BACKUP_POLL_SECONDS=0 PREDEPLOY_BACKUP_TIMEOUT_SECONDS=30 PREDEPLOY_MAX_CONSECUTIVE_ERRORS=3
  unset PREDEPLOY_RETAIN_DAYS
  echo "job-123" > "$FAKE/start"
}
states() { printf '%b' "$1" > "$FAKE/states"; }
run() { # name expect-exit needle [args...]
  local name="$1" want="$2" needle="${3:-}"; shift $(( $# >= 3 ? 3 : $# ))
  local args=("$@"); [[ ${#args[@]} -eq 0 ]] && args=("$VAULT" "$RDS" "$ROLE")
  OUT="$(PATH="$TMP/bin:$PATH" FAKE="$FAKE" bash "$SCRIPT" "${args[@]}" 2>&1)"; RC=$?
  if [[ "$OUT" == *unhandled* ]]; then failn=$((failn+1)); echo "FAIL - $name: fake aws gap"; return; fi
  if [[ "$RC" == "$want" && ( -z "$needle" || "$OUT" == *"$needle"* ) ]]; then
    pass=$((pass+1)); echo "ok   - $name  [exit $RC]"
  else
    failn=$((failn+1)); echo "FAIL - $name (exit $RC, wanted $want${needle:+, output containing '$needle'})"; sed 's/^/       /' <<<"$OUT" | tail -n 15
  fi
}

reset; states 'RUNNING\nRUNNING\nCOMPLETED\n'
run "waits through RUNNING and succeeds on COMPLETED" 0 "recovery point COMPLETED"
grep -q -- '--lifecycle DeleteAfterDays=14' "$FAKE/start.args" && { pass=$((pass+1)); echo "ok   - default retention is 14 days"; } || { failn=$((failn+1)); echo "FAIL - retention argument"; }
grep -q -- "--resource-arn $RDS" "$FAKE/start.args" && grep -q -- "--backup-vault-name $VAULT" "$FAKE/start.args" && { pass=$((pass+1)); echo "ok   - backs up exactly the given RDS instance into the given vault"; } || { failn=$((failn+1)); echo "FAIL - start arguments"; }

reset; states 'FAILED\n'
run "a FAILED job is exit 10: do not migrate" 10 "NOT safe to rely on"

reset; states 'EXPIRED\n'
run "an EXPIRED job is exit 10" 10 "EXPIRED"

reset; export PREDEPLOY_BACKUP_TIMEOUT_SECONDS=1; states 'RUNNING\n'
run "still running at the deadline: exit 12, job left running" 12 "left running"

reset; states 'ERR\n'
run "persistent describe errors are exit 13" 13 "cannot tell whether the recovery point exists"

reset; states 'ERR\nRUNNING\nCOMPLETED\n'
run "a transient describe error is tolerated" 0

reset; echo ERR > "$FAKE/start"; states 'COMPLETED\n'
run "a job that cannot be started is exit 13" 13 "could not start the backup job"

reset; echo None > "$FAKE/start"; states 'COMPLETED\n'
run "no job id is exit 13" 13 "returned no job id"

reset; export PREDEPLOY_RETAIN_DAYS=3; states 'COMPLETED\n'
run "retention below the vault-lock minimum is refused" 64 "retention >= 7"

reset; states 'COMPLETED\n'
run "a non-instance ARN is refused (never back up the wrong thing)" 64 "not an RDS instance ARN" "$VAULT" "arn:aws:s3:::bucket" "$ROLE"

reset; states 'COMPLETED\n'
run "usage error without arguments" 64 "" "$VAULT"

# Wiring in the deploy: opt-in, before the migrate task, and a failure stops the deploy before migrating.
if grep -q 'predeploy-recovery-point.sh' "$DEPLOY" && grep -q 'PREDEPLOY_RECOVERY_POINT' "$DEPLOY"; then
  pass=$((pass+1)); echo "ok   - ecs-deploy.sh calls it, gated by PREDEPLOY_RECOVERY_POINT"
else
  failn=$((failn+1)); echo "FAIL - ecs-deploy.sh does not call the recovery-point script"
fi
a="$(grep -n 'predeploy-recovery-point.sh' "$DEPLOY" | head -1 | cut -d: -f1)"
b="$(grep -n 'run-task' "$DEPLOY" | head -1 | cut -d: -f1)"
if [[ -n "$a" && -n "$b" && "$a" -lt "$b" ]]; then pass=$((pass+1)); echo "ok   - the recovery point is taken BEFORE the migrate task starts"; else failn=$((failn+1)); echo "FAIL - ordering (recovery point line ${a:-?}, run-task line ${b:-?})"; fi
if grep -q 'PRE-DEPLOY RECOVERY POINT FAILED' "$DEPLOY"; then pass=$((pass+1)); echo "ok   - a failed recovery point stops the deploy"; else failn=$((failn+1)); echo "FAIL - failure handling"; fi

echo "predeploy-recovery-point: ${pass} passed, ${failn} failed"
[[ "$failn" -eq 0 ]]
