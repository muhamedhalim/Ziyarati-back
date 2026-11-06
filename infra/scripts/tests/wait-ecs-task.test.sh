#!/usr/bin/env bash
# Offline test for infra/scripts/wait-ecs-task.sh and its wiring in ecs-deploy.sh. A fake `aws` replays a
# scripted sequence of describe-tasks answers, so it needs no AWS account.
#   bash infra/scripts/tests/wait-ecs-task.test.sh
# CI: executed by .github/workflows/terraform.yml (static job).
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../wait-ecs-task.sh"
DEPLOY="$HERE/../ecs-deploy.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

TASK="arn:aws:ecs:eu-central-1:111122223333:task/zt-production/abc123"

# Fake aws: poll N consumes block N of $FAKE/seq (blocks separated by "---"), the last block repeats.
# A block is "<lastStatus>\t<exitCode>\t<stoppedReason>", or ERR (AWS error, exit 254), or NONE.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *"ecs describe-tasks"* ]]; then
  n=$(( $(cat "$FAKE/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FAKE/count"
  block="$(awk -v n="$n" 'BEGIN{b=1} /^---$/{b++; next} {blk[b]=blk[b] $0 "\n"; last=b} END{ if (n>last) n=last; printf "%s", blk[n] }' "$FAKE/seq")"
  case "$block" in
    ERR*)  echo "An error occurred (ThrottlingException) when calling the DescribeTasks operation" >&2; exit 254 ;;
    NONE*) echo "None"; exit 0 ;;
    *)     printf '%s' "$block"; exit 0 ;;
  esac
fi
echo "fake aws: unhandled: $*" >&2; exit 99
EOF
chmod +x "$TMP/bin/aws"

pass=0; failn=0
OUT=""; RC=0
reset() {
  FAKE="$TMP/fake"; rm -rf "$FAKE"; mkdir -p "$FAKE"; export FAKE
  export MIGRATE_POLL_SECONDS=0 MIGRATE_TIMEOUT_SECONDS=30 MIGRATE_MAX_CONSECUTIVE_ERRORS=3
}
seq_is() { printf '%b' "$1" > "$FAKE/seq"; }
run() { # name expect-exit expect-output-substring
  local name="$1" want="$2" needle="${3:-}"
  OUT="$(PATH="$TMP/bin:$PATH" FAKE="$FAKE" bash "$SCRIPT" zt-production "$TASK" 2>&1)"; RC=$?
  if [[ "$OUT" == *unhandled* ]]; then failn=$((failn+1)); echo "FAIL - $name: fake aws gap"; return; fi
  if [[ "$RC" == "$want" && ( -z "$needle" || "$OUT" == *"$needle"* ) ]]; then
    pass=$((pass+1)); echo "ok   - $name  [exit $RC]"
  else
    failn=$((failn+1)); echo "FAIL - $name (exit $RC, wanted $want${needle:+, output containing '$needle'})"; sed 's/^/       /' <<<"$OUT" | tail -n 20
  fi
}

reset; seq_is 'RUNNING\tNone\tNone\n---\nSTOPPED\t0\tEssential container in task exited\n'
run "stops with exit code 0 after running for a while" 0 "container exited 0"

reset; seq_is 'STOPPED\t1\tEssential container in task exited\n'
run "non-zero exit code is a failure the operator can read" 10 "exit code '1'"

reset; seq_is 'STOPPED\tNone\tTask failed to start\n'
run "stopped before the container produced an exit code is a failure" 10 "Task failed to start"

reset; export MIGRATE_TIMEOUT_SECONDS=1; seq_is 'RUNNING\tNone\tNone\n'
run "still running at the deadline: times out and says it was NOT stopped" 12 "NOT stopped"

reset; seq_is 'ERR\n'
run "persistent AWS errors are exit 13, not a guess" 13 "cannot tell whether the migration finished"

reset; seq_is 'ERR\n---\nRUNNING\tNone\tNone\n---\nSTOPPED\t0\tdone\n'
run "a transient AWS error is tolerated" 0

reset; seq_is 'NONE\n'
run "a task that cannot be found is treated as an unusable answer" 13

reset; export MIGRATE_TIMEOUT_SECONDS=abc; seq_is 'STOPPED\t0\tx\n'
run "a bad timeout is a usage error" 64 "invalid TIMEOUT"

# The bound is the whole point: a 30-minute default, not the AWS waiter's ~10 minutes.
reset
if grep -q 'MIGRATE_TIMEOUT_SECONDS:-1800' "$SCRIPT"; then pass=$((pass+1)); echo "ok   - default deadline is 30 minutes"; else failn=$((failn+1)); echo "FAIL - default deadline"; fi

# Wiring: the deploy must use it, must no longer use the 10-minute AWS waiter for the migration,
# and must treat "still running" as a failed deploy that leaves the task alone.
if grep -q 'wait-ecs-task.sh' "$DEPLOY" && ! grep -q 'ecs wait tasks-stopped' "$DEPLOY"; then
  pass=$((pass+1)); echo "ok   - ecs-deploy.sh waits for the migration through wait-ecs-task.sh"
else
  failn=$((failn+1)); echo "FAIL - ecs-deploy.sh still uses the unbounded/short waiter"
fi
if grep -q 'MIGRATION STILL RUNNING' "$DEPLOY" && ! grep -q 'stop-task' "$DEPLOY"; then
  pass=$((pass+1)); echo "ok   - a timed-out migration fails the deploy and is never stopped by it"
else
  failn=$((failn+1)); echo "FAIL - ecs-deploy.sh timeout handling"
fi

echo "wait-ecs-task: ${pass} passed, ${failn} failed"
[[ "$failn" -eq 0 ]]
