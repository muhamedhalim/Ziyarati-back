#!/usr/bin/env bash
# Offline test for infra/scripts/require-release-approval.sh (fake `gh`).
#   bash infra/scripts/tests/require-release-approval.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../require-release-approval.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
# The fake returns what the real `gh api ... --jq` would print for the scenario.
cat > "$TMP/bin/gh" <<'EOF'
#!/usr/bin/env bash
case "${FAKE_APPROVALS:-}" in
  error) echo "HTTP 403: Resource not accessible by integration" >&2; exit 1 ;;
  *)     printf '%s\n' "${FAKE_APPROVALS:-}" ;;
esac
EOF
chmod +x "$TMP/bin/gh"

pass=0; failn=0
run() { # name want-exit needle [env...]   (SCRIPT_ARGS overrides the script arguments)
  local name="$1" want="$2" needle="$3"; shift 3
  OUT="$(env PATH="$TMP/bin:$PATH" GITHUB_REPOSITORY=o/r GITHUB_RUN_ID=42 "$@" bash "$SCRIPT" ${SCRIPT_ARGS:-production} 2>&1)"; RC=$?
  if [[ "$RC" == "$want" && "$OUT" == *"$needle"* ]]; then pass=$((pass+1)); echo "ok   - $name [exit $RC]"
  else failn=$((failn+1)); echo "FAIL - $name (exit $RC, wanted $want / '$needle')"; sed 's/^/       /' <<<"$OUT"; fi
}

run "push with an approval deploys"             0 "release approved"        GITHUB_EVENT_NAME=push FAKE_APPROVALS=approved
run "push without approval is refused"          1 "NOT enforced"            GITHUB_EVENT_NAME=push FAKE_APPROVALS=
run "a rejection always fails"                  1 "REJECTED"                GITHUB_EVENT_NAME=workflow_dispatch FAKE_APPROVALS=approved,rejected
run "manual dispatch without approval proceeds" 0 "started by hand"         GITHUB_EVENT_NAME=workflow_dispatch FAKE_APPROVALS=
run "API failure fails closed"                  1 "could not read"          GITHUB_EVENT_NAME=push FAKE_APPROVALS=error
run "schedule/other events need an approval"    1 "NOT enforced"            GITHUB_EVENT_NAME=repository_dispatch FAKE_APPROVALS=

# --strict (Terraform apply): only a recorded approval passes; a hand-started run is NOT enough.
SCRIPT_ARGS="infra-production --strict"
run "strict: approval recorded applies"          0 "release approved"        GITHUB_EVENT_NAME=workflow_dispatch FAKE_APPROVALS=approved
run "strict: dispatch without approval refused"  1 "requires one (--strict)" GITHUB_EVENT_NAME=workflow_dispatch FAKE_APPROVALS=
run "strict: rejection fails"                    1 "REJECTED"                GITHUB_EVENT_NAME=workflow_dispatch FAKE_APPROVALS=rejected
run "strict: API failure fails closed"           1 "could not read"          GITHUB_EVENT_NAME=workflow_dispatch FAKE_APPROVALS=error
unset SCRIPT_ARGS

echo; echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
