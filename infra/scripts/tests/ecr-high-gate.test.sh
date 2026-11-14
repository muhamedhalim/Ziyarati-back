#!/usr/bin/env bash
# Offline test for infra/scripts/ecr-high-gate.sh (fake `aws`).
#   bash infra/scripts/tests/ecr-high-gate.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../ecr-high-gate.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
cat > "$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
if [[ "${FAKE_AWS_FAIL:-}" == "1" ]]; then echo "AccessDeniedException" ; exit 254; fi
printf '%s\n' "${FAKE_HIGH:-None}"
EOF
chmod +x "$TMP/bin/aws"

cat > "$TMP/allow.txt" <<'EOF'
# id | reason | expiry
CVE-2026-0001 | no fix upstream, not reachable | 2026-12-31
CVE-2026-0002 | expired exception | 2026-01-01
EOF

pass=0; failn=0
run() { # name want needle mode [env...]
  local name="$1" want="$2" needle="$3" mode="$4"; shift 4
  OUT="$(env PATH="$TMP/bin:$PATH" HIGH_ALLOWLIST="$TMP/allow.txt" TODAY_OVERRIDE=2026-11-14 "$@" bash "$SCRIPT" sha256:abc "$mode" 2>&1)"; RC=$?
  if [[ "$RC" == "$want" && "$OUT" == *"$needle"* ]]; then pass=$((pass+1)); echo "ok   - $name [exit $RC]"
  else failn=$((failn+1)); echo "FAIL - $name (exit $RC, wanted $want / '$needle')"; sed 's/^/       /' <<<"$OUT"; fi
}

run "off does nothing"                          0 "off"                    off     FAKE_HIGH="CVE-9"
run "no HIGH findings passes"                   0 "no blocking HIGH"       enforce FAKE_HIGH=None
run "an allow-listed HIGH passes"               0 "allow-listed"           enforce FAKE_HIGH="CVE-2026-0001"
run "an unlisted HIGH blocks in enforce"        1 "not on the allow-list"  enforce FAKE_HIGH="CVE-2026-0001	CVE-2026-7777"
run "an expired exception blocks again"         1 "expired or malformed"   enforce FAKE_HIGH="CVE-2026-0002"
run "warn reports but does not block"           0 "WARNING"                warn    FAKE_HIGH="CVE-2026-7777"
run "API failure blocks in enforce"             1 "could not read"         enforce FAKE_AWS_FAIL=1
run "API failure does not block in warn"        0 "could not read"         warn    FAKE_AWS_FAIL=1

echo; echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
