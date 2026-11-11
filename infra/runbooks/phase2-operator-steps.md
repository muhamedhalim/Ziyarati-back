# Phase 2 operator steps (audit 2026-11-09)

Nothing here is applied. Code is on branch `security/phase2-hardening` (backend and frontend). Order matters where marked. AWS commands: PowerShell, `--region eu-central-1`. Never paste a secret into chat, a ticket or a log.

## 0. Merge and deploy order

1. Merge the backend branch, then the frontend branch, through the protected pipeline.
2. The backend deploy runs three new migrations (all additive): `1730170000000-MfaChallenges`, `1730170100000-UserMustChangePassword`, `1730170200000-FieldEncryption`. Take the pre-migration recovery point first (`enable_predeploy_recovery_point`).
3. Deploy the frontend after the backend (the change-password screen needs `mustChangePassword` on `/auth/me`; the old frontend simply never shows it and keeps working until a flagged user logs in).

## 1. T-202 temporary credentials

The migration flags every staff account that has never signed in. Those users are sent to `/auth/change-password` after signing in and can do nothing else until they change the password. Expect support questions the day it ships; the screen explains itself in English and Arabic.

Not flagged, and why: staff who already signed in with a temporary password cannot be told apart from those who later chose their own (no password-changed timestamp exists). If you want them flagged too, run once, knowingly:
`UPDATE users SET must_change_password = true WHERE id IN (SELECT user_id FROM staff_profiles);` (everyone changes password at next login).

## 2. F-38 MFA challenges

No configuration. Login challenges are now single-use (5 minute expiry, 5 failed attempts burn the challenge, 5 failed attempts per user lock for 15 minutes). A user who opened a login step before the deploy is asked to sign in again.

There is **no 60-second resend cooldown**: TOTP codes are generated on the user's device, nothing is sent, so there is nothing to resend. A cooldown on issuing challenges would only lock out someone retrying a typo'd password.

## 3. T-203 cookies and CSRF

**Session-bound CSRF is live after deploy** in a compatible mode: new logins get a token bound to the session; tokens issued before the deploy are still accepted. To make binding mandatory, wait one refresh-token lifetime (7 days after deploy), then add `CSRF_ALLOW_LEGACY_TOKEN = "false"` to `app_environment` and redeploy. Check first: sign in, change something, confirm no 403s in the API logs for a day with the flag off in a test clinic.

**Host-only auth cookies are a topology change, not a code change.** Today `COOKIE_DOMAIN=ziyaratech.com` makes `access_token` travel to every `*.ziyaratech.com` host, including the page host. Removing it breaks the AI chat WebSocket in the current topology (the browser connects to `api.ziyaratech.com` and only the parent-domain cookie reaches it). The supported fix is direct API routing, already built:

1. Frontend (Vercel): set `NEXT_PUBLIC_API_BASE_URL=https://api.ziyaratech.com` and redeploy.
2. Backend: unset `COOKIE_DOMAIN`; set `CSRF_COOKIE_DOMAIN=ziyaratech.com` (only the readable, authority-free `csrf_token` keeps the parent domain); confirm `FRONTEND_ORIGIN` and CORS allow `https://www.ziyaratech.com` with credentials; `COOKIE_SAMESITE=lax` works because `www` and `api` are the same site.
3. Roll out in this order on a quiet hour: backend first (cookies become host-only on the next login), then the frontend. Everyone signs in again once.
4. Verify in the browser: `access_token` and `refresh_token` appear only under `api.ziyaratech.com`; `csrf_token` under `.ziyaratech.com`; chat WebSocket connects; a sibling host (e.g. `book.`) no longer receives `Cookie: access_token`.

Rollback: restore `COOKIE_DOMAIN`, unset `NEXT_PUBLIC_API_BASE_URL`.

## 4. T-201 WAF and upload limits

**Upload limits** ship on with defaults of 30 uploads/minute per user and 150/minute per clinic. Tune with `UPLOAD_RATE_LIMIT_PER_USER` / `UPLOAD_RATE_LIMIT_PER_TENANT` (`0` disables a layer). Watch for `upload.rate_limited` in the API logs after the deploy.

**WAF review (read-only, done 2026-11-10):** none of the seven rate rules counted a single request in the last 14 days (451,768 requests allowed). Switching them to block would have blocked nothing in that period. Stage it with the new variable:

1. Stage 1 (credential stuffing): `waf_rate_rules_block = true` and `waf_rate_rules_block_only = ["rate-auth", "rate-auth-source-ip"]`. Plan, apply through `infra-production`. Watch `BlockedRequests` per rule for a week.
2. Stage 2: add `rate-public`, `rate-public-source-ip`, `rate-socketio`.
3. Stage 3: add `rate-global-forwarded`, `rate-source-ip-flood` (or drop `waf_rate_rules_block_only` to null to enforce all).

Caveat on the data: a rule that matched nothing in count mode proves clients stayed under the limits, not that the limits are right for a future campaign (a clinic running a large import from one office IP). The auth limits (100 per 5 minutes per client) are the ones to keep an eye on behind a shared clinic NAT.

## 5. F-204 patient identifier encryption

Follow `field-encryption-rollout.md` step by step. Until you do, nothing is encrypted. Staff ID numbers are not covered.

## 6. F-28, F-25, F-40, F-41, JWT secrets

- **F-28:** the open internet now gets `status` and `timestamp` from `/api/v1/health` and `/system/health/liveness`; the commit id needs `Authorization: Bearer <METRICS_TOKEN>`. **The `X-App-Revision` response header is unchanged** because partners are told it exists (`PARTNER_INTEGRATION_GUIDE.md`) and an integration test pins it. If you want the SHA fully private, drop the header in `request-context.middleware.ts` and update that guide.
- **F-25:** HSTS now carries `includeSubDomains` (no `preload`) on the API and the web app. It only covers hosts below `www.` / `api.`, of which none exist. COOP is `same-origin-allow-popups`.
- **F-40:** the live DMARC record is `v=DMARC1; p=none;` with **no `rua`**, so no one receives reports. Add the reporting address first (`dmarc_policy` stays `none`), read the reports for 2 to 4 weeks, then `quarantine` with `dmarc_pct` 25, 50, 100, then `reject`. The records are created by hand in Vercel DNS; the Terraform output prints the exact value. SPF is `~all` on the apex and is left alone: tightening it to `-all` is only safe once you have listed every sender (mailboxes, marketing tools).
- **F-41:** the Meta media token is only sent to Meta hosts, and a regional AI base URL is resolved and refused if any answer is private.
- **JWT secrets:** measured 2026-11-10 without printing values: `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` are 47 characters each, so the new production boot check (minimum 32) passes. A future rotation shorter than 32 fails the new tasks' boot; the ECS circuit breaker keeps the old tasks serving.

## 7. T-205 payments

`TAP_BOOKING_PAYMENTS_ENABLED=true` in production now refuses to boot unless `TAP_STRICT_MERCHANT_ECHO=true` (PAY-001). Both stay off today. Still open and not code: PAY-002 (refund policy on patient cancellation, decision D-2), PAY-004 (disputes; needs Tap's event shape), PAY-015 (the live 1 SAR charge, webhook, refund and next-day CSV proof). Patient payments stay off until all three are closed.
