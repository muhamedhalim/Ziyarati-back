#!/usr/bin/env bash
# Offline test for infra/scripts/edge-token-tfvar.sh (fake `aws`).
#   bash infra/scripts/tests/edge-token-tfvar.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../edge-token-tfvar.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
cat > "$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
case "${FAKE_MODE:-}" in
  notfound) echo "An error occurred (ResourceNotFoundException) when calling the GetSecretValue operation: Secrets Manager can't find the specified secret value for staging label: AWSCURRENT" >&2; exit 254 ;;
  denied)   echo "An error occurred (AccessDeniedException) when calling the GetSecretValue operation" >&2; exit 254 ;;
  empty)    echo "" ;;
  short)    echo "short-token" ;;
  *)        echo "test-edge-token-0123456789abcdef0123456789" ;;
esac
EOF
chmod +x "$TMP/bin/aws"

pass=0; failn=0
run() { # name want-exit needle want-env(yes|no) [env...]
  local name="$1" want="$2" needle="$3" wantenv="$4"; shift 4
  : > "$TMP/github_env"
  OUT="$(env PATH="$TMP/bin:$PATH" GITHUB_ENV="$TMP/github_env" "$@" bash "$SCRIPT" production 2>&1)"; RC=$?
  local got=no; grep -q '^TF_VAR_edge_proxy_token=' "$TMP/github_env" && got=yes
  local leaked=no; [[ "$OUT" == *"test-edge-token-0123456789abcdef0123456789"* && "$OUT" != *"::add-mask::test-edge-token"* ]] && leaked=yes
  if [[ "$RC" == "$want" && "$OUT" == *"$needle"* && "$got" == "$wantenv" && "$leaked" == no ]]; then
    pass=$((pass+1)); echo "ok   - $name [exit $RC]"
  else
    failn=$((failn+1)); echo "FAIL - $name (exit $RC want $want, env $got want $wantenv, leaked $leaked)"; sed 's/^/       /' <<<"$OUT"
  fi
}

run "value present is exported and masked"     0 "masked"         yes
run "missing secret value leaves WAF blind"     0 "header-blind"   no  FAKE_MODE=notfound
run "empty value leaves WAF blind"              0 "is empty"       no  FAKE_MODE=empty
run "access denied fails the job"               1 "could not read" no  FAKE_MODE=denied
run "a short value is refused"                  1 "shorter than 32" no FAKE_MODE=short

echo; echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
