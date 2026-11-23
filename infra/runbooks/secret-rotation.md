# Application secret rotation (audit tasks T-003 / T-108)

**Why:** live Tap, OpenAI and Meta keys sit in a developer `.env`, and none of the application secrets in Secrets Manager (`zt/production/app`, `Tap`, `redis-url`, `database-url`, `bootstrap-super-admin-password`) has ever been rotated. Only the RDS master secret rotates.

**Rules**
- One secret at a time: rotate, deploy, verify, then the next.
- Never print or paste a value. Generate new values straight into Secrets Manager or the provider dashboard.
- Run AWS commands in PowerShell with `--region eu-central-1`.
- After every change: force a new deployment (`aws ecs update-service --force-new-deployment` for `zt-production-api` and `zt-production-worker`), then run the checks in the table.
- Local `.env` afterwards keeps sandbox/test values only (`TAP_TEST_*`, a throwaway OpenAI key, a lab `CREDENTIALS_ENCRYPTION_KEY`).

## Order, blast radius, checks

| # | Secret (key in `zt/production/app` unless noted) | Where the new value comes from | Blast radius | Verify |
|---|---|---|---|---|
| 1 | `TAP_LIVE_SECRET_KEY` (+ the BUNDLE and DOMAIN live keys that exist only in the local `.env`) | Tap dashboard: create new key, then revoke the old one | Payments / subscription checkout fail between update and deploy | `tap-preflight` (`src/tap-preflight.ts`) passes; one live 1-SAR charge in the Tap dashboard flow when approved (PAY-015) |
| 2 | `OPENAI_API_KEY` | OpenAI dashboard: new project key, delete old | AI replies fail until deployed | One AI chat turn in the clinic console |
| 3 | `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `META_APP_REVIEW_ACCESS_TOKEN` (local only) | Meta app dashboard (reset secret; set the new verify token in the webhook config at the same moment) | WhatsApp webhooks rejected until both sides match; signature check fails closed | A test inbound message is accepted; webhook verification handshake succeeds |
| 4 | `METRICS_TOKEN` | `[guid]::NewGuid()` x2 or 48 random bytes (base64url) | Prometheus/health-detail scrapes | `/api/v1/metrics` returns 401 without and 200 with the new bearer |
| 5 | `EDGE_PROXY_TOKEN` | follow `infra/runbooks/edge-proxy-token-rollout.md` (Vercel and API must change together) | Per-IP limits fall back to the shared Vercel address if only one side changes | Edge-token runbook checks |
| 6 | `EMAIL_UNSUBSCRIBE_SECRET` | random 32 bytes | Previously sent unsubscribe links stop working (they have no expiry today) | Send a test email, click its link |
| 7 | `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | two different random 48-byte values | **Routine rotation, no sign-out:** set `JWT_ACCESS_SECRET_PREVIOUS` / `JWT_REFRESH_SECRET_PREVIOUS` to the old values and the main variables to the new ones, deploy, wait one refresh-token lifetime, then unset the `_PREVIOUS` values and deploy again (R1-5; the window covers access, refresh, CSRF-bound tokens and the WebSocket handshake; guest-chat, MFA-challenge and unsubscribe tokens are short-lived and are not covered). **Rotation after a leak:** leave `_PREVIOUS` unset so the leaked value stops working at once; every user is signed out, so announce a maintenance minute and do it off-peak | Login works; old cookies get 401 and the app returns to login; refresh rotation works |
| 8 | `CREDENTIALS_ENCRYPTION_KEY` | random 32 bytes, base64 | MFA secrets, integration/OAuth credentials, webhook secrets, the WhatsApp token, tenant AI keys and clinic knowledge text are `enc:v1:` ciphertext under this key. **Never swap it alone.** SIA-01 procedure: (1) set `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` = the old value and `CREDENTIALS_ENCRYPTION_KEY` = the new value in one `put-secret-value`, add `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` to `app_secret_keys` first, deploy (decrypts with both, encrypts with the new); (2) one-off task with the API task definition: `npm run credentials:reencrypt -- status`, then `reencrypt --apply`; (3) `status` again | Step 3 shows `previous_key_only = 0` and `undecryptable = 0`; then remove `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` from the secret and `app_secret_keys`, deploy; an MFA login and an integration connection test still work |
| 9 | `zt/production/database-url` (app DB role password) | rotate the role password in Postgres via the `db-access` runbook, update the secret | API/worker lose DB until redeployed; do role password and secret in one step | Readiness endpoint with the metrics token shows DB up |
| 10 | `zt/production/bootstrap-super-admin-password` | confirm the bootstrap super-admin changed its password and enrolled MFA; then rotate or delete the secret | none if already changed | Super-admin logs in with MFA |

Valkey token: see `valkey-token-rotation.md`.

## Generating values without displaying them

```powershell
$bytes = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
$new = [Convert]::ToBase64String($bytes).Replace('+','-').Replace('/','_').TrimEnd('=')
```

Updating one key inside the JSON secret without printing the others (`jq` is not assumed; use PowerShell):

```powershell
$cur = aws secretsmanager get-secret-value --region eu-central-1 --secret-id zt/production/app --query SecretString --output text | ConvertFrom-Json
$cur.METRICS_TOKEN = $new
aws secretsmanager put-secret-value --region eu-central-1 --secret-id zt/production/app --secret-string ($cur | ConvertTo-Json -Compress)
Remove-Variable cur,new
```

(`ConvertTo-Json` escapes non-ASCII; the app secret holds ASCII only.)

## SIA-01: values exposed on a workstation (2026-11-22 audit)

The 019 audit found that `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` and `CREDENTIALS_ENCRYPTION_KEY` in a developer `.env` had the production fingerprints. Treat them as leaked:

1. Code (shipped with the SIA remediation): access tokens without `sid` are refused on REST and on the WebSocket handshake, so the leaked signing secret can no longer mint a token that skips the logout check. A forged token still needs a live `sid`, which the attacker does not have.
2. Row 7 **after a leak**: new `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET`, `_PREVIOUS` left **unset**. Everyone signs in once.
3. Row 8 for `CREDENTIALS_ENCRYPTION_KEY` (re-encryption, then drop `_PREVIOUS`).
4. Proof that no local file still holds a production value (values never printed): in the operator-session PowerShell window, from `Ziyarati-back`,
   `node infra/scripts/secret-fingerprint-check.cjs --files .env,.env.production.local,.env.local` → every key `no match`, exit 0.
5. A token signed with the OLD access secret gets 401 (`/api/v1/auth/me`), and a correctly signed token without `sid` gets 401 (covered by `test/auth-sessionless-token.e2e-spec.ts`).

## After rotation

- [ ] `LastChangedDate` is today for `zt/production/app` and `Tap`.
- [ ] Old keys are revoked at Tap, OpenAI and Meta.
- [ ] Local `.env` and `.env.production.local` contain no live or production value; delete the `*tfplan*` files.
- [ ] Add a 90-day calendar entry; optionally enable Secrets Manager rotation for `database-url` once a rotation Lambda exists.
- [ ] Update `docs/quality/2026-11-08-remediation-verification-audit.md` items I-11 and I-12.
