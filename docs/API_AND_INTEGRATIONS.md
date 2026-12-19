# API surfaces and external integrations

This document covers how clients reach the backend, how each external provider is wired, and how inbound and outbound webhooks are authenticated.

It was verified against the code on **2026-12-19** at `cfaa1ffe`. Production switch values come from `infra/terraform/environments/production/terraform.tfvars`; they are labelled "TF-defined" and are **not** checked against the running service. Labels follow [README.md](README.md#verification-labels).

## 1. API surfaces [VERIFIED]

| Surface | Base | Authentication | Notes |
|---|---|---|---|
| Staff REST | `/api/v1/*` | HttpOnly `access_token` cookie (JWT HS256), CSRF double-submit, permissions | The clinic and platform consoles. Module routes are in [BACKEND_REFERENCE.md](BACKEND_REFERENCE.md). |
| Patient REST | `/api/v1/patient/*`, `/api/v1/patient-auth/*` | Patient session (phone OTP), through `PATIENT_ACCESS_GUARD` | ZiyaraBooking. Separate secrets, cookies and tables from staff auth. |
| Public REST | `/api/v1/public/*` and the webhook paths | None (`@Public()`); throttled | Discovery, guest chat, booking, contact, plans, signed action links, unsubscribe |
| Partner (M2M) | `/api/v1/integrations/*` | `X-API-Key: zk_…` or `Authorization: ApiKey zk_…` → `ApiKeyAuthGuard` (hash, active, expiry, tenant status, scopes, per-key rate limit) | The contract is generated into [PARTNER_INTEGRATION_GUIDE.md](PARTNER_INTEGRATION_GUIDE.md). |
| Realtime | Socket.IO namespace `/ai` | Same access JWT as REST (`WsAuthService`); CORS allow-list | See [ARCHITECTURE.md §6](ARCHITECTURE.md#6-realtime-verified). |
| Health | `/api/v1/health` (plain), `/api/v1/system/health/liveness` and `/readiness` | Public | Readiness checks the database, Redis, schema guards and queues. Detail is returned only to a metrics-authorised caller. |
| Metrics | API `GET /api/v1/metrics`; worker `:9091/metrics` | `METRICS_TOKEN` (`MetricsAuthGuard`) | Prometheus format |

**Conventions** (`src/common`):
- Request DTOs are validated by `GlobalValidationPipe`, with whitelisting.
- Errors have one canonical shape, produced by `AllExceptionsFilter`, with stable `code` values.
- A correlation id is propagated per request.
- Times are ISO-8601 UTC on the wire. The clinic zone is applied when the server resolves dates (see [timezone-saudi-standard.md](timezone-saudi-standard.md)).

**API docs.** Swagger is served at `/docs` when `ENABLE_API_DOCS=true`, and the partner docs at `/docs/integrations` when `ENABLE_INTEGRATION_DOCS=true` (`src/config/api-docs.ts`). Both are `"false"` in the production tfvars. The partner guide is also published as the generated Markdown file; never edit it by hand, because `src/config/integration-api-guide.spec.ts` checks it.

## 2. Inbound webhooks [VERIFIED]

Every provider endpoint is `@Public()`. The provider's own signature, checked over the **raw body**, is the authentication (`NestFactory.create(..., { rawBody: true })`, plus a dedicated parser for Meta). Processing is idempotent: see [DATABASE.md §4](DATABASE.md#4-database-level-invariants-verified).

| Provider | Endpoint (`/api/v1/…`) | Verification | Code |
|---|---|---|---|
| Tap (payments) | `POST payments/webhooks/tap` | `hashstring` header: HMAC-SHA256 of the charge fields, fail-closed. Then a row lock and a unique webhook-event insert. | `modules/payments/payment-webhook.controller.ts`, `webhooks/tap-webhook.verifier.ts` |
| Tap (merchant onboarding) | `POST payments/webhooks/tap/onboarding/:token` | Tap signs nothing here. An unguessable per-session URL token authenticates, and the body is recorded only as an advisory claim. The reply is always 200. | `modules/payments/tap-onboarding-callback.controller.ts` |
| Meta WhatsApp (messages, statuses, template events) | `GET whatsapp/webhooks/verify` (handshake), `POST whatsapp/webhooks/events` | `X-Hub-Signature-256` (HMAC-SHA256 with `META_APP_SECRET`). The tenant is resolved from the stored WABA or phone-number id, never from the payload alone. | `modules/whatsapp/whatsapp-webhook.controller.ts` |
| Meta WhatsApp (notification status callbacks) | `GET/POST webhooks/notifications/whatsapp` | `X-Hub-Signature-256`; `timingSafeEqual` | `modules/notifications/notification-webhook.controller.ts` |
| Wafeq (ZATCA) | `POST zatca/webhooks/wafeq/:environment` | `webhook-signature` over the raw body, with a per-environment `whsec_…` secret and a `_PREVIOUS` secret during rotation | `modules/zatca/webhooks/zatca-webhook.controller.ts` |
| Partners | `POST integrations/inbound/:connectionId` | HMAC over the raw body. The default scheme is `hmac_sha256_timestamped_v2` over `"{ts}\n{eventId}\n{eventType}\n{body}"`; two legacy schemes are still accepted. Replay guard. | `modules/integration-platform/inbound/*`, `integration-platform.constants.ts:566` |
| Amazon SES (bounces, complaints) | No HTTP endpoint | The worker reads SQS (`SES_FEEDBACK_QUEUE_URL`). The SES configuration set publishes to SNS, then SQS, and only SES may publish. | `modules/email/feedback/ses-feedback.consumer.ts` |

## 3. Outbound webhooks to partners [VERIFIED]

- Clinics register endpoints under `platform/webhooks/endpoints`, which needs `platform.webhooks.outbound.manage`. The secret is shown once and can be rotated.
- Endpoint URLs pass an SSRF guard (`modules/platform/webhook-url-guard.ts`).
- Deliveries run on the `webhooks.deliver` queue, with retries and the `webhooks.dlq` dead-letter queue. They can be replayed manually (`platform/webhooks/deliveries/:id/replay`).
- Headers (`modules/platform/webhook.constants.ts`):

| Header | Meaning |
|---|---|
| `X-Webhook-Id` | Identifies one delivery. Stable across automatic retries; a manual replay gets a new id. |
| `X-Webhook-Event` | The event type |
| `X-Webhook-Timestamp` | Signing timestamp |
| `X-Webhook-Signature` | v1: HMAC over `{ts}.{body}` |
| `X-Webhook-Signature-V2` | v2: HMAC over `{ts}\n{id}\n{event}\n{body}` |
| `X-Webhook-Original-Id` | Stable identity of the event. Partners de-duplicate on this header. |

## 4. External providers

| Provider | Purpose | Seam | Production switch (TF-defined) |
|---|---|---|---|
| OpenAI | Chat, embeddings and batch for the AI features | `modules/ai/providers/openai-*.ts`, `routing/ai-model-registry.ts` | `OPENAI_API_KEY` secret is present |
| Tap Payments | Clinic payments, payment links, refunds, merchant onboarding, platform subscription checkout | `modules/payments/providers/tap/*` (one HTTP client) | `PAYMENT_PROVIDER=tap`, `TAP_ENV=live`; recurring and booking payments `false` |
| Meta WhatsApp Cloud API | WhatsApp messaging, templates, Embedded Signup | `modules/whatsapp/meta/*`, `providers/meta-whatsapp.provider.ts`; Graph `v25.0` by default (`META_GRAPH_API_VERSION`) | Meta secrets present |
| Amazon SES | Transactional and marketing email | `modules/email/providers/ses.provider.ts` | `EMAIL_ENABLED=true` |
| Unifonic | SMS (patient OTP) | `modules/sms/providers/unifonic` | `SMS_PROVIDER` is not set, so it defaults to `noop`. `PATIENT_OTP_ENABLED` is not set, so it defaults to `false`. |
| Wafeq | ZATCA e-invoicing | `modules/zatca/wafeq/*` | `WAFEQ_ZATCA_MODE` is not set, so it defaults to `disabled` |
| NPHIES (CHI) | Health-insurance eligibility, authorization, claims | `modules/nphies/*`, mTLS, optional egress proxy `NPHIES_EGRESS_PROXY_URL` | `NPHIES_ENVIRONMENT` is not set, so it defaults to `disabled` |
| Geoapify | Address search and reverse geocoding for the branch map | `modules/location` (`GEOCODER` port) | `GEOAPIFY_API_KEY` secret is present |
| Amazon S3 | Private uploads, exports, evidence | `modules/storage` | `MALWARE_SCAN_MODE=require-clean` |

`AZURE_OPENAI_API_KEY` is accepted by the config schema and reported by the AI monitoring page, but **no Azure adapter exists** [NOT IMPLEMENTED].

### 4.1 Tap

- **Money truth is the webhook**, reconciled against the provider:
  - payment reconciliation runs every 10 minutes;
  - two provider-report reconciliation jobs run on the worker schedule;
  - unpaid bookings expire every 2 minutes.
- **Refunds** take a client idempotency key and are reaped if they stall.
- **Saved methods and recurring charges** exist in code (`tap-saved-method.ts`) behind `TAP_RECURRING_ENABLED`. It is off in production, so renewals are paid manually.
- **Status:** [PARTIALLY VERIFIED]. The unit and e2e suites use a Tap stub, and live verification is not part of this document. Payment rules are in [FINANCIAL-RULES.md](FINANCIAL-RULES.md).

### 4.2 Meta WhatsApp Cloud API

**Number onboarding** [VERIFIED in code]:
- Embedded Signup creates the WABA and phone-number link.
- A STANDARD number is then registered with `POST /{phone-number-id}/register`. A Coexistence (WhatsApp Business app) number is never registered.
- `whatsapp_accounts.registration_status` takes these values:

| Value | Meaning | Can send |
|---|---|---|
| `REGISTERED` | Meta accepted the registration, or already reports the number as live | yes |
| `NOT_REGISTERED` | Not registered; see `registration_error` | no |
| `NOT_REQUIRED` | The number is on the WhatsApp Business app | yes |
| `NULL` | Never checked | yes |

- `POST /whatsapp/accounts/:id/register` re-checks the number and registers it only if it is not live (`meta/whatsapp-phone-registration.service.ts`, migration `1730188100000-WhatsappPhoneRegistration`).
- The two-step PIN is platform-generated and stored encrypted. It is never returned or logged, and `credentials-reencrypt` covers it.
- A number that already has two-step verification returns `PIN_REQUIRED`.
- Meta allows 10 registration attempts per number per 72 hours, and nothing retries automatically.

Open items:
- `data_localization_region` is not sent.
- The frontend Embedded Signup request still uses the v2/v3 shape. Meta serves it as v4, which we have not tested.
- A payment method on each clinic WABA is an owner action in WhatsApp Manager. Without it, sends can fail with error `131042`.

**Templates** [VERIFIED in code]:
- **Meta owns every template and every verdict.** `whatsapp_templates` is a mirror, and nothing in the product can write `approved`.
- The local statuses are `draft`, `pending_review`, `approved`, `rejected`, `paused` and `disabled`. Only `approved` is sendable. An unknown Meta status maps to `pending_review`, never to `approved`.
- **Identity is (tenant, WABA, name, language)** (migration `1730193200000-WhatsappTemplatePerWabaIdentity`). Approval never carries over between WABAs, so each clinic WABA holds its own copy with its own Meta id and verdict. The decision is recorded in [TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md#td-06-whatsapp-templates-are-per-waba-copies).
- **Creating a template:**
  - `POST /whatsapp/templates/validate` is a dry run that returns stable error codes.
  - `POST /whatsapp/templates` validates, calls Meta **before** writing anything, then mirrors Meta's answer.
  - On a timeout, the service looks the template up by name and adopts it, or reports `outcomeUnknown`; never resubmit in that case.
  - A duplicate name and language returns 409.
- **Keeping status current** uses three paths, ordered by `last_synced_at`:
  1. signed webhooks (`message_template_status_update`, `template_category_update`);
  2. a full pull, `POST /whatsapp/onboarding/templates/sync`;
  3. a single refresh, `POST /whatsapp/templates/:id/refresh`.
  A send refused with 132001/132015/132016 triggers a refresh.
- **Central library:**
  - 100 catalogue entries: 50 families × Arabic/English, in 17 groups, with categories UTILITY or MARKETING (`template-library/template-library.catalog.ts`).
  - The library is code, never seeded per tenant.
  - A clinic adopts an entry into a draft copy on one WABA, then submits it.
  - Bulk submission runs as durable background jobs (`library/bulk-jobs`). They are paced by a per-WABA create budget (`WHATSAPP_TEMPLATE_CREATES_PER_HOUR`, default 60; Meta's cap is 100) and stop on rate limits, 5xx, timeouts, token errors or the WABA template cap.
- **Sending** requires `approved`, the same WABA as the sender (`SUBMIT_WABA_MISMATCH` / `WABA_MISMATCH`) and a fillable shape. Parameters come from the template's own placeholders, filled by `NotificationVariableResolver` from trusted rows (never clinical data). An unresolved placeholder blocks the send.
- **Not built:** authentication (OTP) templates, media headers, header and URL-button parameters except the reschedule link, carousels, and editing a template in place.
- **Manual Meta configuration** (no code does this):
  - subscribe the app webhook to `messages`, `message_template_status_update` and `template_category_update`;
  - keep Advanced Access for `whatsapp_business_management`;
  - complete business verification, which raises the cap from 250 templates per WABA.

### 4.3 ZATCA through Wafeq [PARTIALLY VERIFIED]

- **Scope:** B2C simplified invoices and credit notes.
- **Filing:** the worker files on the `zatca` queue; signed-XML follow-up and reconciliation run every minute.
- **Enabling it:** clinic enablement is a super-admin action, with a reason and step-up.
- **Not proven:** nothing has been tested against the real Wafeq or ZATCA services, only a local simulator.
- **Production:** the TF-defined mode is `disabled`.

Configuration, go-live and incident steps are in [runbooks/zatca-einvoicing.md](runbooks/zatca-einvoicing.md).

### 4.4 NPHIES [PARTIALLY VERIFIED]

- **Coverage:** eligibility, prior authorization, claims, communication and polling (spec 020), over mTLS with evidence encrypted under KMS.
- **Egress decision:** NPHIES traffic must leave from a KSA egress; see [TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md#td-01-nphies-egress-from-a-ksa-host).
- **Production:** the TF-defined environment is `disabled`.

Records, the threat model and the pentest plan are in [nphies/](nphies/).

### 4.5 Geoapify (branch map)

The backend proxies `GET /geocode/search` and `GET /geocode/reverse`. It holds the private key, validates input, rate-limits per tenant (fail-closed) and normalises the response behind `GeocoderPort`. The frontend tile key is separate and restricted by referrer. Details are in [BRANCH-MAP-LOCATION.md](BRANCH-MAP-LOCATION.md).

### 4.6 Email and SMS

- **Email:** `EmailService` is the only business entry point. It applies suppression and unsubscribe (`public/unsubscribe`, signed tokens) and takes SES feedback from SQS.
- **SMS:** `SmsService` exposes no provider outside its module. Production refuses `SMS_PROVIDER=noop` when patient OTP is on (`env.validation.ts`).
