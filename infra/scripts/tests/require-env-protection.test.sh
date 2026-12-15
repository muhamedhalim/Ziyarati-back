#!/usr/bin/env bash
# Offline test for infra/scripts/require-env-protection.sh (fake `gh`).
#   bash infra/scripts/tests/require-env-protection.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../require-env-protection.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
# The fake prints what the real `gh api ... --jq` prints: "<reviewer count>\t<can_admins_bypass>".
cat > "$TMP/bin/gh" <<'FAKE'
#!/usr/bin/env bash
case "${FAKE_ENV:-}" in
  missing) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  denied)  echo "HTTP 403: Resource not accessible by integration" >&2; exit 1 ;;
  *)       printf '%s\n' "${FAKE_ENV}" ;;
esac
FAKE
chmod +x "$TMP/bin/gh"

pass=0; failn=0
run() { # name want-exit needle fake-output
  local name="$1" want="$2" needle="$3"
  OUT="$(env PATH="$TMP/bin:$PATH" GITHUB_REPOSITORY=o/r FAKE_ENV="$4" bash "$SCRIPT" infra-production 2>&1)"; RC=$?
  if [[ "$RC" == "$want" && "$OUT" == *"$needle"* ]]; then pass=$((pass+1)); echo "ok   - $name [exit $RC]"
  else failn=$((failn+1)); echo "FAIL - $name (exit $RC, wanted $want / '$needle')"; sed 's/^/       /' <<<"$OUT"; fi
}

run "missing environment is refused (GitHub would create it unprotected)" 1 "does not exist"       missing
run "environment without reviewers is refused"                           1 "no required reviewer" "$(printf '0\tfalse')"
run "protected environment passes"                                       0 "1 required reviewer"  "$(printf '1\tfalse')"
run "admin bypass passes with a warning"                                 0 "can bypass"           "$(printf '2\ttrue')"
run "API failure fails closed"                                           1 "could not read"       denied
run "unparseable answer fails closed"                                    1 "no required reviewer" "garbage"

echo; echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
