#!/usr/bin/env bash
# Offline test for infra/scripts/db-access-power.sh (fake `aws`).
#   bash infra/scripts/tests/db-access-power.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../db-access-power.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
cat > "$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
args="$*"
echo "$args" >> "$CALLS"
case "$args" in
  *"ec2 describe-instances --filters"*) [[ "${FAKE_NO_INSTANCE:-}" == "1" ]] && echo "" || echo "i-0abc" ;;
  *"ec2 describe-instances --instance-ids"*) echo "${FAKE_STATE:-running}" ;;
  *"ec2 start-instances"*|*"ec2 stop-instances"*) ;;
  *"ssm describe-instance-information"*) echo "${FAKE_PING:-Online}" ;;
  *"ssm describe-sessions"*) echo "${FAKE_SESSIONS:-0}" ;;
  *) echo "unhandled: $args" >&2; exit 99 ;;
esac
EOF
chmod +x "$TMP/bin/aws"

pass=0; failn=0
run() { # name want needle args... [env]
  local name="$1" want="$2" needle="$3"; shift 3
  : > "$TMP/calls"
  OUT="$(env PATH="$TMP/bin:$PATH" CALLS="$TMP/calls" DB_ACCESS_POLL_SECONDS=0 DB_ACCESS_WAIT_SECONDS=2 "${ENVV[@]}" bash "$SCRIPT" "$@" 2>&1)"; RC=$?
  if [[ "$RC" == "$want" && "$OUT" == *"$needle"* ]]; then pass=$((pass+1)); echo "ok   - $name [exit $RC]"
  else failn=$((failn+1)); echo "FAIL - $name (exit $RC, wanted $want / '$needle')"; sed 's/^/       /' <<<"$OUT"; fi
}
called() { grep -q "$1" "$TMP/calls"; }

ENVV=(FAKE_STATE=stopped);        run "status reports the state"            0 "is stopped" status
ENVV=(FAKE_STATE=stopped);        run "start starts a stopped instance"     0 "ready"      start
called "ec2 start-instances" && { pass=$((pass+1)); echo "ok   - start-instances was called"; } || { failn=$((failn+1)); echo "FAIL - start-instances not called"; }
ENVV=(FAKE_STATE=running);        run "start on a running instance"         0 "already running" start
ENVV=(FAKE_STATE=stopped FAKE_PING=ConnectionLost); run "start times out when SSM never comes online" 1 "not Online" start
ENVV=(FAKE_STATE=running FAKE_SESSIONS=1);  run "stop refuses with an active session"  2 "REFUSING"  stop
called "ec2 stop-instances" && { failn=$((failn+1)); echo "FAIL - stopped despite an active session"; } || { pass=$((pass+1)); echo "ok   - nothing stopped while a session is active"; }
ENVV=(FAKE_STATE=running FAKE_SESSIONS=0);  run "stop stops an idle instance"          0 "stopping" stop
called "ec2 stop-instances" && { pass=$((pass+1)); echo "ok   - stop-instances was called"; } || { failn=$((failn+1)); echo "FAIL - stop-instances not called"; }
ENVV=(FAKE_STATE=stopped);        run "stop on a stopped instance is a no-op" 0 "already stopped" stop
ENVV=(FAKE_NO_INSTANCE=1);        run "no instance is reported"             1 "no instance named" status
ENVV=(FAKE_STATE=running);        run "bad action is rejected"              64 "usage" bogus

echo; echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
