<#
.SYNOPSIS
  Start an MFA-gated operator session in this PowerShell window.

.EXAMPLE
  . .\infra\scripts\operator-session.ps1 -Code 123456
  aws sts get-caller-identity        # must show assumed-role/zt-production-operator/...
  terraform -chdir=infra/terraform/environments/production plan

.NOTES
  Dot-source it (leading ". ") so the variables stay in your window. Terraform cannot prompt for an MFA code
  from a profile, so the AWS CLI assumes the role and Terraform inherits the short-lived credentials from
  the environment. Nothing is written to disk. Credentials expire in one hour. Close the window or run
  `Remove-Item Env:AWS_ACCESS_KEY_ID, Env:AWS_SECRET_ACCESS_KEY, Env:AWS_SESSION_TOKEN` to end the session.
#>
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^\d{6}$')][string]$Code,
  [string]$AccountId = '270370109141',
  [string]$RoleArn = "arn:aws:iam::$AccountId`:role/zt-production-operator",
  [string]$MfaSerial = "arn:aws:iam::$AccountId`:mfa/ziyarati-terraform",
  [ValidateRange(900, 3600)][int]$Seconds = 3600
)

# Dot-sourced scripts share the caller's scope: restore this at the end so the window is not left in 'Stop' mode.
$priorErrorAction = $ErrorActionPreference
$ErrorActionPreference = 'Stop'

# The call must be made by the long-term key of the default profile, never by an earlier role session.
Remove-Item Env:AWS_SESSION_TOKEN, Env:AWS_ACCESS_KEY_ID, Env:AWS_SECRET_ACCESS_KEY -ErrorAction SilentlyContinue

$json = aws sts assume-role `
  --role-arn $RoleArn `
  --role-session-name ("operator-" + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) `
  --serial-number $MfaSerial `
  --token-code $Code `
  --duration-seconds $Seconds `
  --output json
if ($LASTEXITCODE -ne 0) { throw "assume-role failed (wrong or expired code, or the role does not exist yet)" }

$c = ($json | ConvertFrom-Json).Credentials
if (-not $c.AccessKeyId -or -not $c.SecretAccessKey -or -not $c.SessionToken) { throw 'assume-role returned no credentials' }

$env:AWS_ACCESS_KEY_ID = $c.AccessKeyId
$env:AWS_SECRET_ACCESS_KEY = $c.SecretAccessKey
$env:AWS_SESSION_TOKEN = $c.SessionToken
$ErrorActionPreference = $priorErrorAction
Write-Host "operator session until $($c.Expiration). Run: aws sts get-caller-identity"
