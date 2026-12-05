# SMS provider: first enablement, switching and rollback (spec 022, task T017)

**Scope.** Patient sign-in codes for ZiyaraBooking are sent by SMS through one seam,
`src/modules/sms/`. Business code calls `SmsService` only; the provider is chosen by one setting,
`SMS_PROVIDER` (`noop` | `unifonic`). Contract: `Ziyarati-full/specs/022-ziyarabooking-patient-portal-growth/contracts/sms-provider.md`.

**Rules**
- Never print or paste a secret value. Write it straight into Secrets Manager (`--region eu-central-1`).
- A key listed in `app_secret_keys` (`infra/terraform/environments/<env>/terraform.tfvars`) that is
  missing from the `<prefix>/app` JSON secret **stops the ECS tasks from starting**. Always write the
  secret first, then add the key name to `app_secret_keys`, then apply.
- Staging first, then production. Watch the alarms below during and after every flip.
- The WhatsApp integration is not involved and is never changed by this runbook.

## A. Before the first enablement (one time, operator)

| # | Step | Done when |
|---|---|---|
| A1 | Unifonic account; Saudi Sender ID registered as **Transactional** (3–11 alphanumeric, NOC on letterhead, signatory + stamp) — task T003 | Sender ID approved |
| A2 | Register the `PATIENT_OTP` templates (Arabic and English separately) with the exact text in `src/modules/sms/sms-templates.ts` | Both approved; registration ids written into `cstRef` in that file and into spec 022 `research.md` |
| A3 | Confirm in the Unifonic portal: request encoding (the adapter sends form fields), recipient format (international, no `+`), delivery-report option, IP allow-list | Answers recorded in spec 022 `research.md` (Q1); adapter adjusted in `buildRequest` if needed |
| A4 | If IP allow-listing is on: give Unifonic the NAT gateway EIPs (`terraform output` of `modules/network`) | Unifonic confirms |
| A5 | Calendar reminder: Sender ID and templates are valid for one year | Reminder set |

## B. Secrets and settings (per environment, staging then production)

1. Generate and store, in one `put-secret-value` on `zt/<env>/app` (merge with the existing JSON; never overwrite other keys):
   `UNIFONIC_APP_SID` (from the Unifonic portal), `PATIENT_OTP_PEPPER`, `PATIENT_JWT_ACCESS_SECRET`,
   `PATIENT_JWT_REFRESH_SECRET` (48 random bytes each, all different, never equal to the staff JWT secrets).
2. Add those four key names to `app_secret_keys` in the environment's `terraform.tfvars`; plan, review, apply.
3. Non-secret settings in the ECS environment map: `SMS_PROVIDER=unifonic`, `UNIFONIC_SENDER_ID=<registered id>`,
   `SMS_ALLOWED_COUNTRY_CODES=SA`, optionally `UNIFONIC_BASE_URL` (default `https://el.cloud.unifonic.com`)
   and `PATIENT_OTP_GLOBAL_HOURLY_MAX`.
4. Deploy with `PATIENT_OTP_ENABLED=false`. The service boots; nothing is sent yet.
5. `secret-fingerprint-check` passes; the API logs no env-validation error.

The boot refuses: `SMS_PROVIDER=unifonic` without `UNIFONIC_APP_SID` / `UNIFONIC_SENDER_ID`; production with
`PATIENT_OTP_ENABLED=true` and `SMS_PROVIDER=noop`; a patient secret under 32 characters or equal to another
secret; a non-https or non-Unifonic `UNIFONIC_BASE_URL` in production.

## C. Switch on (staging, then production)

1. Staging with `SMS_PROVIDER=noop` and `PATIENT_OTP_ENABLED=true`: run the OTP e2e suite (codes are read
   from the noop test sink only under `NODE_ENV=test`).
2. Staging with `SMS_PROVIDER=unifonic`: request a code for an internal test number; it arrives within 30 s;
   the text matches the registered template exactly.
3. Production: set `SMS_PROVIDER=unifonic`, `PATIENT_OTP_ENABLED=true`, deploy. Canary with internal numbers.
4. Watch for 30 minutes: `ProviderFailures{Provider=unifonic}`, `OtpSent`, `OtpSendFailed`, `OtpVerifyFailed`,
   `OtpRateLimited` (CloudWatch, `infra/terraform/modules/monitoring/logs.tf`).

## D. Switching to another provider

1. Add `src/modules/sms/providers/<name>/` implementing `SmsProvider` (never throws for an expected failure,
   maps errors to `ACCEPTED` / `REJECTED_PERMANENT` / `FAILED_TRANSIENT`, logs no number, body or secret).
2. Register it in `SMS_PROVIDER_REGISTRY` (`sms-provider.registry.ts`) and in the `SMS_PROVIDER` Joi enum
   (`src/config/env.validation.ts`), with its own required settings.
3. Add its egress host to `src/modules/data-governance/subprocessor-register.ts` (and the file to
   `subprocessor-egress.spec.ts`), and its host to `provider-instrumentation.ts` so failures are counted;
   add the label to `alarm_providers`.
4. Register the Sender ID and **identical** template text with the new provider (CST rules unchanged).
5. Secrets: section B with the new provider's credential keys.
6. Staging flip + OTP e2e, then production flip with the alarms watched (section C).

No change is needed in `patient-auth`, booking or any other business module. `sms-boundary.spec.ts` fails the
build if anything outside `src/modules/sms` imports a provider.

## E. Rollback

| Situation | Action |
|---|---|
| Provider outage, patients cannot get codes | Set `PATIENT_OTP_ENABLED=false` and deploy (sign-in and OTP-gated booking pause; the anonymous AI booking path is unchanged unless `PUBLIC_AI_BOOKING_REQUIRE_VERIFIED_PATIENT=true`) |
| New provider misbehaves after a switch | Set `SMS_PROVIDER` back to the previous value and deploy |
| SMS pumping (`warning-otp-send-spike`) | Lower `PATIENT_OTP_GLOBAL_HOURLY_MAX`, deploy; check `patient.otp.rate_limited` by scope; consider narrowing `SMS_ALLOWED_COUNTRY_CODES` |
| Leaked `UNIFONIC_APP_SID` | Regenerate in the Unifonic portal, `put-secret-value`, force a new deployment |

## Staging dry-run record

| Date | Environment | noop → unifonic → noop | Delivery time | By |
|---|---|---|---|---|
| _pending (needs A1–A3)_ | staging | | | |
