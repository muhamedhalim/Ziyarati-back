#!/usr/bin/env bash
# Offline test for infra/scripts/post-apply-live-checks.sh (fake `aws` and `curl`).
#   bash infra/scripts/tests/post-apply-live-checks.test.sh
# Proves the script stays read-only (every AWS operation it can call is a describe/list/get/simulate
# verb), runs end to end without AWS, and covers the 019 verification checks.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../post-apply-live-checks.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
cat > "$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$1 $2" >> "$CALLS"
case "$1 $2" in
  "iam list-users") echo "" ;;
  *) echo "None" ;;
esac
EOF
printf '#!/usr/bin/env bash\necho 404\n' > "$TMP/bin/curl"
chmod +x "$TMP/bin/aws" "$TMP/bin/curl"

pass=0; failn=0
ok()   { pass=$((pass+1)); echo "ok   - $1"; }
fail() { failn=$((failn+1)); echo "FAIL - $1"; }

# 1. Static: every `aws <service> <operation>` written in the script is read-only.
BAD="$(grep -oE 'aws [a-z0-9-]+ [a-z0-9-]+' "$SCRIPT" | awk '{print $3}' | sort -u \
  | grep -vE '^(describe|list|get|batch-get|simulate)-' || true)"
[[ -z "$BAD" ]] && ok "only read-only AWS operations in the script" || fail "mutating operation(s): $BAD"

# 2. Runtime: it runs to the end with no AWS access, and every call it actually made is read-only.
export CALLS="$TMP/calls"; : > "$CALLS"
OUT="$(env PATH="$TMP/bin:$PATH" AWS_REGION=eu-central-1 bash "$SCRIPT" 2>&1)"; RC=$?
[[ "$RC" == "0" && "$OUT" == *"done (read-only)"* ]] && ok "runs to completion offline" || fail "exit $RC"
RBAD="$(awk '{print $2}' "$CALLS" | sort -u | grep -vE '^(describe|list|get|batch-get|simulate)-' || true)"
[[ -z "$RBAD" ]] && ok "every executed call is read-only" || fail "executed mutating call(s): $RBAD"

# 3. Coverage: each IaC-ready 019 finding has its check.
for id in SIA-03 SIA-12 SIA-13 SIA-14 SIA-15 SIA-18 SIA-19 SIA-21 SIA-23; do
  [[ "$OUT" == *"== $id "* ]] && ok "covers $id" || fail "missing $id"
done

echo; echo "passed: $pass  failed: $failn"
[[ "$failn" == "0" ]]
