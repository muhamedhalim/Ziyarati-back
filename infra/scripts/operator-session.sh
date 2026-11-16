#!/usr/bin/env bash
# Start an MFA-gated operator session for this shell (Git Bash, WSL, Linux, macOS).
#
#   eval "$(infra/scripts/operator-session.sh 123456)"     # 123456 = the current 6-digit code from the authenticator app
#   aws sts get-caller-identity                              # must show assumed-role/zt-production-operator/...
#   terraform -chdir=infra/terraform/environments/production plan
#
# WHY A SCRIPT: Terraform's S3 backend and AWS provider cannot prompt for an MFA code when a profile has
# `mfa_serial`, so a profile-based role switch fails with "AssumeRoleTokenProvider". The AWS CLI can, so the CLI
# assumes the role and Terraform inherits the short-lived credentials from the environment.
#
# The credentials go to stdout only, as `export` lines for eval, and expire in one hour. Nothing is written to
# disk. The long-lived key of the calling IAM user is read from the normal default profile and is NOT exported.
#
# Overrides: OPERATOR_ROLE_ARN, OPERATOR_MFA_SERIAL, OPERATOR_SESSION_SECONDS (max 3600).
set -euo pipefail

ACCOUNT_ID="${OPERATOR_ACCOUNT_ID:-270370109141}"
ROLE_ARN="${OPERATOR_ROLE_ARN:-arn:aws:iam::${ACCOUNT_ID}:role/zt-production-operator}"
MFA_SERIAL="${OPERATOR_MFA_SERIAL:-arn:aws:iam::${ACCOUNT_ID}:mfa/ziyarati-terraform}"
SECONDS_VALID="${OPERATOR_SESSION_SECONDS:-3600}"
CODE="${1:-}"

if ! [[ "$CODE" =~ ^[0-9]{6}$ ]]; then
  echo "usage: eval \"\$($0 <6-digit MFA code>)\"" >&2
  exit 2
fi
if ! [[ "$SECONDS_VALID" =~ ^[0-9]+$ ]] || ((SECONDS_VALID < 900 || SECONDS_VALID > 3600)); then
  echo "OPERATOR_SESSION_SECONDS must be 900..3600 (the role's maximum session is one hour)" >&2
  exit 2
fi

# The call must be made by the long-term key, never by an earlier role session: drop any session token first.
out="$(env -u AWS_SESSION_TOKEN -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY aws sts assume-role \
  --role-arn "$ROLE_ARN" \
  --role-session-name "operator-$(date +%s)" \
  --serial-number "$MFA_SERIAL" \
  --token-code "$CODE" \
  --duration-seconds "$SECONDS_VALID" \
  --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken,Expiration]' \
  --output text)"

read -r ak sk st exp <<<"$out"
if [[ -z "${ak:-}" || -z "${sk:-}" || -z "${st:-}" ]]; then
  echo "assume-role returned no credentials" >&2
  exit 1
fi

printf 'export AWS_ACCESS_KEY_ID=%q\n' "$ak"
printf 'export AWS_SECRET_ACCESS_KEY=%q\n' "$sk"
printf 'export AWS_SESSION_TOKEN=%q\n' "$st"
echo "operator session until ${exp}. Run: aws sts get-caller-identity" >&2
