#!/usr/bin/env bash
# Offline test for infra/scripts/gate-variable-watch.sh.
#   bash infra/scripts/tests/gate-variable-watch.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../gate-variable-watch.sh"
pass=0; failn=0
run() { # name want-exit needle [env...]
  local name="$1" want="$2" needle="$3"; shift 3
  OUT="$(env -u SECURITY_SCAN_GATE -u IMAGE_HIGH_GATE -u ALLOW_CRITICAL_IMAGE_FINDINGS "$@" bash "$SCRIPT" 2>&1)"; RC=$?
  if [[ "$RC" == "$want" && "$OUT" == *"$needle"* ]]; then pass=$((pass+1)); echo "ok   - $name [exit $RC]"
  else failn=$((failn+1)); echo "FAIL - $name (exit $RC, wanted $want / '$needle')"; sed 's/^/       /' <<<"$OUT"; fi
}

run "nothing set is safe"                 0 "all at their safe values"
run "explicit safe values"                0 "all at their safe values"  SECURITY_SCAN_GATE=enforce IMAGE_HIGH_GATE=enforce ALLOW_CRITICAL_IMAGE_FINDINGS=false
run "security scan downgraded to warn"    2 "SECURITY_SCAN_GATE=warn"   SECURITY_SCAN_GATE=warn
run "HIGH gate turned off"                2 "IMAGE_HIGH_GATE=off"       IMAGE_HIGH_GATE=off
run "CRITICAL findings allowed"           2 "ALLOW_CRITICAL_IMAGE_FINDINGS=true" ALLOW_CRITICAL_IMAGE_FINDINGS=true
run "an unknown value is not safe"        2 "IMAGE_HIGH_GATE=Enforce"   IMAGE_HIGH_GATE=Enforce
run "several downgrades are all listed"   2 "ALLOW_CRITICAL_IMAGE_FINDINGS=true" SECURITY_SCAN_GATE=off ALLOW_CRITICAL_IMAGE_FINDINGS=true

echo; echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
