#!/usr/bin/env bash
# Offline test for infra/scripts/require-security-scan.sh. A fake `gh` replays a scripted answer.
#   bash infra/scripts/tests/require-security-scan.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../require-security-scan.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
cat > "$TMP/bin/gh" <<'EOF'
#!/usr/bin/env bash
# $FAKE_GH: file with the JSON answer; "ERR" = API failure. FAKE_GH_THEN: a second answer used from the 2nd call on.
n=$(( $(cat "$FAKE_DIR/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FAKE_DIR/n"
f="$FAKE_GH"; [[ "$n" -gt 1 && -n "${FAKE_GH_THEN:-}" ]] && f="$FAKE_GH_THEN"
if grep -q '^ERR' "$f"; then echo "api error" >&2; exit 1; fi
cat "$f"
EOF
chmod +x "$TMP/bin/gh"

pass=0; failn=0
run() { # name want-exit needle [env...]
  local name="$1" want="$2" needle="$3"; shift 3
  rm -f "$TMP/n"
  OUT="$(env PATH="$TMP/bin:$PATH" FAKE_DIR="$TMP" SECURITY_SCAN_POLL_SECONDS=0 SECURITY_SCAN_TIMEOUT_SECONDS=1 "$@" bash "$SCRIPT" 0123456789abcdef 2>&1)"; RC=$?
  if [[ "$RC" == "$want" && "$OUT" == *"$needle"* ]]; then pass=$((pass+1)); echo "ok   - $name [exit $RC]"
  else failn=$((failn+1)); echo "FAIL - $name (exit $RC, wanted $want / '$needle')"; sed 's/^/       /' <<<"$OUT"; fi
}

echo '[{"status":"completed","conclusion":"success","event":"push"}]' > "$TMP/green.json"
echo '[{"status":"completed","conclusion":"failure","event":"push"}]' > "$TMP/red.json"
echo '[{"status":"in_progress","conclusion":"","event":"push"}]' > "$TMP/running.json"
echo '[]' > "$TMP/none.json"
echo 'ERR' > "$TMP/err.json"

run "green scan passes"                    0  "succeeded"              FAKE_GH="$TMP/green.json"
run "red scan blocks"                      10 "finished red"           FAKE_GH="$TMP/red.json"
run "a green run beats an older red one"   0  "succeeded"              FAKE_GH="$TMP/green.json"
run "still running past the deadline"      12 "no finished security"   FAKE_GH="$TMP/running.json"
run "no scan at all"                       12 "no finished security"   FAKE_GH="$TMP/none.json"
run "API errors"                           13 "no usable answer"       FAKE_GH="$TMP/err.json" SECURITY_SCAN_TIMEOUT_SECONDS=60
run "running then green"                   0  "succeeded"              FAKE_GH="$TMP/running.json" FAKE_GH_THEN="$TMP/green.json" SECURITY_SCAN_TIMEOUT_SECONDS=30
run "warn mode never blocks a red scan"    0  "WARN"                   FAKE_GH="$TMP/red.json" SECURITY_SCAN_GATE=warn

echo; echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
