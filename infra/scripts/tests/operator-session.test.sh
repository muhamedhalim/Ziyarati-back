#!/usr/bin/env bash
# Offline test of infra/scripts/operator-session.sh with a fake `aws` (no AWS call, no credential).
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/../operator-session.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail=0
check() { if [[ "$2" == "$3" ]]; then echo "ok   - $1"; else echo "FAIL - $1 (got '$2', want '$3')"; fail=1; fi; }

# 0. the script is documented to be RUN directly (`eval "$(infra/scripts/operator-session.sh 123456)"`), so it must be
# committed executable. A Windows checkout cannot show the bit, so a missing +x only surfaces on a Linux runner as
# "Permission denied" and every check below failing with an empty output. Skipped outside a git checkout.
mode="$(git -C "$here" ls-files -s -- ../operator-session.sh 2>/dev/null | cut -d' ' -f1)"
if [[ -n "$mode" ]]; then
  check "operator-session.sh is committed executable (git mode)" "$mode" "100755"
fi

# fake aws: records its arguments, prints canned credentials as `--output text` would
cat >"$tmp/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >"$FAKE_AWS_ARGS"
if [[ "${FAKE_AWS_FAIL:-}" == 1 ]]; then echo "An error occurred (AccessDenied)" >&2; exit 254; fi
printf 'ASIAEXAMPLEKEY\tsecret/with+chars=\ttoken/with+chars==\t2026-11-16T12:00:00+00:00\n'
EOF
chmod +x "$tmp/aws"
export PATH="$tmp:$PATH" FAKE_AWS_ARGS="$tmp/args"

# 1. a good code produces eval-able export lines and a one-hour MFA call against the operator role
out="$(AWS_SESSION_TOKEN=old AWS_ACCESS_KEY_ID=oldkey "$script" 123456 2>/dev/null)"
check "exports the access key id" "$(grep -c "^export AWS_ACCESS_KEY_ID=ASIAEXAMPLEKEY$" <<<"$out")" "1"
check "exports a session token" "$(grep -c "^export AWS_SESSION_TOKEN=" <<<"$out")" "1"
eval "$out"
check "eval sets the session token" "${AWS_SESSION_TOKEN}" "token/with+chars=="
check "eval keeps special characters of the secret" "${AWS_SECRET_ACCESS_KEY}" "secret/with+chars="
args="$(cat "$tmp/args")"
check "assumes the operator role" "$(grep -c "role/zt-production-operator" <<<"$args")" "1"
check "passes the MFA serial and code" "$(grep -c -- "--serial-number arn:aws:iam::270370109141:mfa/ziyarati-terraform --token-code 123456" <<<"$args")" "1"
check "asks for one hour" "$(grep -c -- "--duration-seconds 3600" <<<"$args")" "1"

# 2. input validation: no call is made for a bad code or bad duration
rm -f "$tmp/args"
"$script" 12345 >/dev/null 2>&1; check "5-digit code is rejected (exit 2)" "$?" "2"
"$script" abcdef >/dev/null 2>&1; check "non-numeric code is rejected (exit 2)" "$?" "2"
OPERATOR_SESSION_SECONDS=7200 "$script" 123456 >/dev/null 2>&1; check "a duration over one hour is rejected (exit 2)" "$?" "2"
check "no aws call was made for rejected input" "$([[ -e "$tmp/args" ]] && echo called || echo none)" "none"

# 3. an AWS failure is a failure, and prints nothing that could be eval'd
res="$(FAKE_AWS_FAIL=1 "$script" 123456 2>/dev/null)"; code=$?
check "aws failure propagates a non-zero exit" "$([[ $code -ne 0 ]] && echo nonzero || echo zero)" "nonzero"
check "aws failure prints no export lines" "$res" ""

# 4. nothing is written to disk by the script (only the fake's args file exists in tmp)
check "no credential file was created" "$(find "$tmp" -type f ! -name aws ! -name args | wc -l | tr -d ' ')" "0"

exit $fail
