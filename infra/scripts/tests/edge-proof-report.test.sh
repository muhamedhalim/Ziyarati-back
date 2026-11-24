#!/usr/bin/env bash
# Offline test for infra/scripts/edge-proof-report.sh (fake `aws`).
#   bash infra/scripts/tests/edge-proof-report.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../edge-proof-report.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
# FAKE_ROWS: the text `get-query-results --query results[]...` prints; FAKE_STATUS: query status.
cat > "$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$2" >> "$CALLS"
case "$2" in
  start-query) [[ "${FAKE_START:-ok}" == ok ]] && echo "q-1" || { echo "AccessDeniedException" >&2; exit 254; } ;;
  get-query-results)
    if [[ "$*" == *"--query status"* ]]; then echo "${FAKE_STATUS:-Complete}"; else printf '%b' "${FAKE_ROWS:-}"; fi ;;
esac
EOF
chmod +x "$TMP/bin/aws"
export CALLS="$TMP/calls"

pass=0; failn=0
run() { # name want-exit needle [env...]
  local name="$1" want="$2" needle="$3"; shift 3
  : > "$CALLS"
  OUT="$(env PATH="$TMP/bin:$PATH" EDGE_PROOF_POLL_SECONDS=0 EDGE_PROOF_POLLS=2 "$@" bash "$SCRIPT" 24 2>&1)"; RC=$?
  if [[ "$RC" == "$want" && "$OUT" == *"$needle"* ]]; then pass=$((pass+1)); echo "ok   - $name [exit $RC]"
  else failn=$((failn+1)); echo "FAIL - $name (exit $RC, wanted $want / '$needle')"; sed 's/^/       /' <<<"$OUT"; fi
}

run "edge proven on >= 95%"            0 "verdict: OK"            FAKE_ROWS='edge_proof\tvalid\nn\t980\nedge_proof\tabsent\nn\t20\n'
run "below threshold"                  2 "BELOW threshold"        FAKE_ROWS='edge_proof\tvalid\r\nn\t500\r\nedge_proof\tabsent\r\nn\t500\r\n'
run "a mismatch is flagged"            2 "MISMATCH"               FAKE_ROWS='edge_proof\tvalid\nn\t990\nedge_proof\tmismatch\nn\t3\n'
run "token not configured on the API"  2 "no edge_proof field"    FAKE_ROWS='n\t1200\n'
run "query refused fails closed"       1 "could not start"        FAKE_START=denied
run "query never completes"            1 "did not complete"       FAKE_STATUS=Running

# The hours argument is validated before any AWS call.
OUT="$(env PATH="$TMP/bin:$PATH" bash "$SCRIPT" 9999 2>&1)"; [[ $? == 1 ]] && { pass=$((pass+1)); echo "ok   - out-of-range hours refused"; } || { failn=$((failn+1)); echo "FAIL - out-of-range hours"; }

# Read-only: the only operations used are start-query and get-query-results.
: > "$CALLS"; env PATH="$TMP/bin:$PATH" EDGE_PROOF_POLL_SECONDS=0 FAKE_ROWS='edge_proof\tvalid\nn\t1\n' bash "$SCRIPT" >/dev/null 2>&1
if [[ -z "$(sort -u "$CALLS" | grep -vE '^(start-query|get-query-results)$')" ]]; then pass=$((pass+1)); echo "ok   - only Logs Insights read calls"
else failn=$((failn+1)); echo "FAIL - unexpected AWS calls: $(sort -u "$CALLS" | tr '\n' ' ')"; fi

echo; echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
