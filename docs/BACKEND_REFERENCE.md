# Backend reference: modules and business logic

All 67 feature-module folders in `src/modules/`, grouped by domain. Each entry gives the module's responsibility, the route prefixes its controllers mount under `/api/v1`, and anything a maintainer must know.

How this was built: a read-only scan of `src/modules/**` (`@Controller` prefixes, `*.service.ts`, module imports and each `*.module.ts` docstring) on **2026-12-19** at `cfaa1ffe`. Route prefixes are [VERIFIED] from decorators. One-line responsibilities are taken from the module's own docstring and code, and are [VERIFIED] at the level stated, not per endpoint. Runtime architecture is in [ARCHITECTURE.md](ARCHITECTURE.md); the data model is in [DATABASE.md](DATABASE.md).

Shared conventions:
- Every tenant route resolves the tenant from the session (`TenantContextService`), never from input.
- Authorization uses `@RequirePermissions` / `@RequireAnyPermission` with `PermissionsGuard`, or `@Roles` for platform routes.
- Plan gating uses `@RequireFeature`, `@RequireActiveSubscription` or `@NoEntitlementRequired` (`src/modules/entitlements/decorators/`).
- `src/modules/entitlements/` is not a Nest module. It holds the shared entitlement decorators, `feature-registry.ts`, `usage-metric.ts` and `tenant-access-decision.ts`.

## 1. Clinic operations

| Module | Routes | Responsibility |
|---|---|---|
| `tenant` | `tenants`, `branches`, `verification-documents`, `staff-targets` | The clinic aggregate: tenant settings (1:1), branches, verification documents with approval events, and staff targets |
| `staff` | `staff`, `staff/import`, `working-hours`, `compensation` | Staff aggregate, working hours and shifts, compensation, Excel import |
| `services` | `services`, `services/categories`, `services/import` | Service catalogue: the source of truth for bookable services, categories and their hierarchy, and service↔branch links |
| `scheduling` | `scheduling/availability`, `scheduling/slots`, `scheduling/blocked-slots`, `scheduling/holidays` | Availability engine. `AvailabilityService.assertBookable` is called in-transaction by booking. |
| `appointment` | `appointments`, `reviews`, `reviews/visit-feedback`, `platform/reviews` | Appointment lifecycle (booking `appointment-booking.ts`, lifecycle `appointment-lifecycle.ts`) and reviews and moderation |
| `patient-queue` | `queue` | Walk-in / day-of queue: check-in, call, start, complete, skip, recall, no-show |
| `waitlist` | `waitlist` | Waitlist and waitlist offers (works with `patient-actions`) |
| `medical-records` | `clinical` | Clinical records |
| `crm` | `crm/customers` (+ `/addresses`, `/files`, `/notes`, `/profile`, `/tags`), `crm/customers/import`, `crm/segments`, `crm/tags` | Customers (patients) of a clinic, segments, tags, files, import |
| `activity-log` | `activity` | Clinic-facing activity log: a read projection over `audit_logs` |
| `clinic-dashboard` | `dashboard` | Read-only dashboard counts (a leaf module; mutates nothing) |
| `location` | `geocode` | Address search and reverse geocoding for the branch map picker, through the `GEOCODER` port (Geoapify). See [BRANCH-MAP-LOCATION.md](BRANCH-MAP-LOCATION.md). |
| `storage` | `uploads` | Private S3 object storage gateway; `StorageService` signs, verifies and deletes objects for other modules |
| `verification-audit` | (none) | Append-only audit trail for verification documents |
| `documents` | (none) | PDF rendering seam (`DocumentRendererService`) for invoices and report export. Worker role only. |

## 2. Patients, marketplace and public surfaces

ZiyaraBooking is the patient marketplace (spec 022).

| Module | Routes | Responsibility |
|---|---|---|
| `public-discovery` | `public/discovery` | Anonymous clinic, branch, service and staff directory and free-slot lookup (read-only raw queries; eligibility in `public-eligibility.ts`) |
| `public-booking` | `public/booking` | Lets an anonymous visitor or signed-in patient create a real appointment in the chosen clinic without holding that clinic's tenant permissions (AI conversational flow and booking sheet) |
| `patient-auth` | `patient-auth`, `patient` | Patient identity: phone OTP over SMS, patient sessions, and the patient access guard. Has its own secrets, cookies and tables, separate from staff auth. |
| `patient-portal` | `patient`, `patient/account`, `patient/appointments`, `patient/dependents`, `patient/favorites`, `patient/invoices`, `patient/preferences` | Signed-in patient features: confirm, cancel, reschedule and claim bookings; family members, favourites, preferences, consent, invoices |
| `patient-actions` | `public/appointments/action`, `public/waitlist/offer`, `public/reviews/link` | Signed self-service action links: cancel, reschedule, waitlist offer response, review link |
| `guest-chat` | `public/guest` | Anonymous AI chat sessions (guest tokens signed with the access secret) |
| `attribution` | `public/attribution`, `marketing/tracking-links` | Campaign tracking links and booking attribution (§2.1) |
| `marketplace-listing` | `marketplace-listing`, `platform/marketplace-listings` | Clinic marketplace profile and platform approval |
| `public-contact` | `public/contact`, `platform/contact-leads` | Website contact form and platform lead list |

### 2.1 Tracking links and attribution [VERIFIED in code; production switch NOT VERIFIED]

- **Links.** A clinic creates one short link per advertising placement. It needs `marketing.links.manage`; reading needs `marketing.links.read`. The target is the clinic, one doctor or one service. Source, medium and campaign are required, content is optional. Source, medium and target are immutable after creation. Links are deactivated, never deleted. Link creation is available on every plan (`@NoEntitlementRequired`).
- **Counting.** Opening `/r/{code}` on the marketplace records a visit and sets the signed httpOnly cookie `zb_attr`. The visitor is stored only as a salted HMAC: no IP address and no personal data.
- **Attribution.** A booking confirmed through the public marketplace or the patient portal within 30 days (`ATTRIBUTION_WINDOW_MS`, `src/modules/attribution/attribution.constants.ts`) is attributed to the last tracked visit. Staff, phone, WhatsApp and AI-chat bookings are not counted. Recording an attribution never fails the booking.
- **Platform switch.** `ATTRIBUTION_ENABLED` (`src/config/env.validation.ts`) is off by default, and it is **not set** in production tfvars. While it is off, links still redirect but nothing is recorded.
- **Not built:** QR codes, editing campaign/content in the UI (the `PATCH` endpoint exists), a notice when the switch is off, bot filtering beyond the 30/min throttle, unique visitors, link expiry, branch targets.

## 3. Messaging and engagement

| Module | Routes | Responsibility |
|---|---|---|
| `notifications` | `notification-templates`, `notification-rules`, `scheduled-notifications`, `notification-logs`, `notifications/inbox`, `webhooks/notifications/whatsapp` | Rule-driven notifications (reminders, confirmations, birthday greetings, and others), templates, scheduled sends, the in-app inbox, and delivery status (`NotificationDeliveryService`) |
| `whatsapp` | `whatsapp/accounts`, `whatsapp/onboarding`, `whatsapp/templates`, `whatsapp/contacts`, `whatsapp/analytics`, `whatsapp/webhooks`, `admin/whatsapp/dlq` | WhatsApp Business through Meta Cloud API (Graph `v25.0` by default, `src/modules/whatsapp/meta/graph-api-version.ts`): embedded signup and number registration, templates, the 24 h service window, inbound AI replies, webhooks, DLQ. Details in [API_AND_INTEGRATIONS.md §4.2](API_AND_INTEGRATIONS.md#42-meta-whatsapp-cloud-api). |
| `email` | `platform/email-logs`, `public/unsubscribe` | `EmailService` is the only business entry point. Providers sit behind `EmailProviderFactory` (SES or noop). It also handles suppression, unsubscribe tokens, and SES feedback. |
| `sms` | (none) | `SmsService` seam (`SMS_PROVIDER`: `unifonic` or `noop`; production refuses `noop` when patient OTP is on) |
| `campaigns` | `campaigns`, `campaigns/:campaignId/recipients`, `campaigns/delivery`, `campaign-analytics`, `admin/campaigns/dlq` | Queue-native campaigns: `launch → fanout → processRecipient`, per-tenant token-bucket rate limiting, reputation guard, DLQ and recovery |
| `conversations` | `conversations`, `conversations/:conversationId/messages`, `…/participants`, `messages/:messageId/attachments`, `conversation-analytics` | Unified inbox. A message and its initial status are written in one transaction. |
| `workflow` | `workflows` | Event → conditions → actions automation on the EventEmitter2 bus, executed through the `workflow` queue |
| `admin-notifications` | `admin/notifications` | In-app notifications for super-admins (e.g. verification submitted) |

**Send guarantees.** WhatsApp sends are attempted at most once automatically, and ambiguous outcomes are marked uncertain. See [ARCHITECTURE.md §7](ARCHITECTURE.md#7-durability-and-idempotency-contract-verified).

## 4. AI

| Module | Routes | Responsibility |
|---|---|---|
| `ai` | `ai/agents`, `ai/conversations`, `ai/knowledge-bases`, `ai/knowledge`, `ai/prompts`, `ai/tools`, `ai/training-files`, `ai/handovers`, `ai/analytics` | The AI engine: agents, prompts, RAG (pgvector), the tool-calling turn loop, model routing, metering, the cost ledger, quota reservations, guardrails, data minimization, evaluation and batch |
| `ai-orchestrator` | `ai/orchestrator`, `ai/conversations` | Cross-channel entry point and session manager on top of `AiExecutionService` |
| `ai-realtime` | `ai-realtime`, `conversations`, `ai/handovers`; WebSocket `/ai` | Realtime gateway: booking assistant, live chat, presence, handover to a human agent |
| `ai-memory` | `ai/memory` | Long-term memory (embeddings in pgvector) |
| `ai-session` | (none) | Conversation ownership and session state (split out to break a dependency cycle) |
| `ai-bot-actor` | (none) | The least-privilege per-tenant `ai-bot` principal that AI-initiated writes run as |

**Models [VERIFIED].**
- The only provider is OpenAI. The registry (`src/modules/ai/routing/ai-model-registry.ts`) holds exactly two models, both GA:
  - `gpt-5.6-luna`, tier ECONOMY;
  - `gpt-5.6-terra`, tier POWERFUL.
- Both models support tools, streaming and structured outputs. Neither accepts temperature, and reasoning effort is `none`.
- Adapters live in `src/modules/ai/providers/` (`openai-chat`, `openai-embedding`, `openai-batch`, `noop-ai`). A model circuit breaker sits in front of them.
- The registry comment mentioning Anthropic/Azure adapters describes an extension point. **No such adapter exists.**

**A turn [VERIFIED structure].** `src/modules/ai/execution/` runs these stages: turn guards → quota reservation (`ai-quota-reservation.service.ts`) → planner → RAG → tool loop (`ai-tool-loop.ts`; tools perform real booking actions as the bot actor) → accounting (`ai-turn-accounting.ts`, usage metering) → timeline mirror.

**Cost ownership [VERIFIED].**
- `ai-cost-ledger.service.ts` writes a `cost_owner` (`CLINIC` | `PLATFORM`, `src/modules/ai/cost/ai-usage-ledger.ts`).
- The public booking assistant is platform-paid and does not consume the clinic's allowance.
- Clinic-initiated embedding work (knowledge, training files) reserves its allowance before the provider is paid (`ai/providers/embedding-usage.ts`).

**Interactive limits.** These are read from config:

| Setting | Default | Defined in |
|---|---|---|
| `AI_INTERACTIVE_TURN_DEADLINE_MS` | 35000 | `src/config/env.validation.ts` |
| `AI_TURN_LOCK_TTL_MS` | 180000 | `src/config/env.validation.ts` |
| `OPENAI_STREAM_IDLE_TIMEOUT_MS` | 20000 | read directly in `openai-chat.provider.ts`; it is not in the Joi schema or `.env.example` |

**Provider reconciliation.** `GET /platform/ai-monitoring/reconciliation?compareProvider=true` compares the ledger with OpenAI's Usage API when `OPENAI_ADMIN_KEY` and `OPENAI_USAGE_PROJECT_ID` are set. [NOT VERIFIED] live: it has never been run against the real API.

## 5. Payments, billing and finance

| Module | Routes | Responsibility |
|---|---|---|
| `payments` | `payments`, `payments/merchant-account`, `payment-merchants`, `payment-links`, `public/payments`, `payments/webhooks`, `payments/webhooks/tap/onboarding`, `invoices`, `refunds`, `settlements`, `transactions`, `tenant-tax-profile`, `platform/payments`, `platform/finance/reconciliation` | Clinic money: invoices, payments, payment links, refunds, settlements, merchant onboarding, reconciliation. `PaymentsCoreModule` holds the shared primitives (config, the single Tap HTTP client, the online-payment capability). |
| `subscription-billing` | `billing`, `subscriptions`, `usage`, `feature-flags`, `public/plans`, `platform/billing`, `platform/billing/paid-activation`, `platform/billing/tenants/:tenantId`, `platform/feature-flags` | Platform plans and subscriptions: checkout, renewal and prorated upgrades, free-access overrides and trials, usage limits, feature flags, the guards `SubscriptionAccessGuard` and `FeatureGuard` |
| `billing-upgrades` | `billing-upgrade-requests`, `platform/billing-upgrade-requests` | Add-on and upgrade requests on top of the existing entitlement and payment primitives |
| `resource-pricing` | `resource-catalog`, `resource-purchases`, `platform/resource-catalog` | Sellable-resource pricing catalogue and purchases |
| `consultation-sales` | (none) | The operational Sales ledger (value of consultations that have started) |
| `expenses` | `expenses` | Clinic expenses (spec 018) |
| `treasury` | `treasury` | Treasury, cash and cash-register shifts (spec 018) |
| `finance-periods` | `finance/periods`, `finance/settings` | Month close, period locks, finance settings |
| `analytics` | `analytics`, `analytics/dashboard`, `analytics/events`, `analytics/finance`, `analytics/journey`, `analytics/reports/{daily,monthly,staff}` | Tenant-scoped analytics and reports. The metric definitions are in [FINANCIAL-RULES.md](FINANCIAL-RULES.md) (`analytics/metric-registry.ts`). |
| `report-export` | `reports/export` | Report export (PDF/Excel through `documents` and `storage`) |

Key facts [VERIFIED]:
- **Gateway.** `PAYMENT_PROVIDER` selects the gateway: `tap`, or a noop gateway outside production (`src/modules/payments/providers/`). Production tfvars set `tap`.
- **Tap features off in production.** `TAP_RECURRING_ENABLED` and `TAP_BOOKING_PAYMENTS_ENABLED` default to false and are `false` in production tfvars.
- **Tap webhooks** are verified by `payments/webhooks/tap-webhook.verifier.ts` (fail closed), de-duplicated by a unique insert under a row lock, and reconciled against the ledger.
- **Platform billing is locked to PAID** (`LOCKED_BILLING_MODE`, `subscription-billing/billing-mode.service.ts`). `PUT /platform/billing/mode {free}` is refused. The FREE→PAID activation procedure is historical: see [PAID-ACTIVATION-RUNBOOK.md](PAID-ACTIVATION-RUNBOOK.md).
- **Free-trial messaging** is switched by the platform setting `billing.trial_messages_enabled` (`platform/settings.registry.ts`, off by default).
- **Finance scripts** (backfills, invoice re-derivation) are dry-run by default: [runbooks/finance-scripts.md](runbooks/finance-scripts.md).

## 6. Regulated integrations

| Module | Routes | Responsibility |
|---|---|---|
| `nphies` | `nphies`, `nphies/{eligibility-checks,authorizations,claims,communications,messages,payers,tenant-payers,code-mappings,provider-profiles,credentials}`, `nphies/customers/:customerId/coverages`, `platform/nphies/{credentials,provider-profiles}` | NPHIES (Saudi health-insurance exchange, spec 020): provider profile and credentials (mTLS), eligibility, prior authorization, claims, communication, polling. The queues are `nphies-outbound`, `nphies-poll`, `nphies-inbound` and `nphies-maintenance`. Records are in [nphies/](nphies/). |
| `zatca` | `zatca`, `zatca/documents`, `zatca/webhooks/wafeq`, `platform/zatca` | ZATCA e-invoicing through Wafeq (spec 021): B2C simplified invoices and credit notes, device onboarding, signed-XML follow-up on the `zatca` queue. Runbook: [runbooks/zatca-einvoicing.md](runbooks/zatca-einvoicing.md). |

Both are [PARTIALLY VERIFIED]: they are tested against local simulators only, not against the real NPHIES or Wafeq/ZATCA services.

## 7. Integration platform (machine-to-machine)

| Module | Routes | Responsibility |
|---|---|---|
| `integration` | `integrations/{me,branches,services,staff,customers,appointments,availability}` | Thin external API for partners (API-key auth, scopes). It wraps existing domain services and has no business logic. |
| `integration-platform` | `platform/integrations`, `…/connections`, `…/import-jobs`, `…/sync`, `…/conflicts`, `…/webhooks`, `…/oauth`, `…/staff-provisioning`, `integrations/inbound` | The integration bounded context. Its sub-folders are `admission`, `connections`, `mappings`, `write` (the one mutation path), `idempotency`, `imports`, `sync`, `conflicts`, `providers`, `inbound`, `oauth` and `staff`. |
| `platform` | `platform/{api-keys,api-logs,settings,files,specialties,developer-docs,webhook-logs}`, `platform/webhooks/{endpoints,deliveries}` | Shared infrastructure, not a business domain: `ApiKeyAuthGuard` / `IntegrationScopeGuard`, outbound signed webhooks (`webhooks.deliver`), system settings, maintenance mode (`MaintenanceGuard`), API request logging (`ApiLoggingInterceptor`) |

The partner contract is generated in [PARTNER_INTEGRATION_GUIDE.md](PARTNER_INTEGRATION_GUIDE.md); do not edit it by hand. The module-boundary decision is in [TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md#td-09-integration-platform-module-boundaries).

## 8. Platform administration (super-admin and platform staff)

| Module | Routes | Responsibility |
|---|---|---|
| `platform-dashboard` | `platform/dashboard` | Control-centre composition over the monitoring, ticket and usage modules |
| `platform-monitoring` | `platform/monitoring` | Read-only infra health: queues, SQL logs, storage |
| `platform-ai-monitoring` | `platform/ai-monitoring` | Read-only AI usage and cost aggregation, and provider reconciliation |
| `platform-finance` | `platform/finance` | Read-only marketplace financial reporting over the payments ledger |
| `platform-usage` | `platform/usage`, `platform/usage-reports` | Cross-tenant usage, reusing `UsageService` / `SubscriptionService` |
| `platform-sales` | `platform/sales`, `platform/sales/me`, `platform/sales/clinic-import` | Sales staff (`platform_sales`): clinic ownership history, commission targets, clinic import |
| `platform-staff` | `platform/staff` | Super-admin management of platform customer-service and sales staff |
| `platform-users` | `platform/users` | User directory and login-email correction |
| `platform-support` | `platform/support/clinics`, `platform/support/jobs` | Read-only, sanitised cross-tenant support console |
| `support-tickets` | `support-tickets`, `platform/support-tickets` | Clinic support tickets, triaged by platform staff |
| `rbac-audit` | `platform/rbac` | Read-only RBAC audit centre |
| `data-governance` | `privacy/requests` | Data-subject export and erasure, the request trail and deletion evidence. It also holds the classification and subprocessor registers that generate the tables in `infra/docs/{DATA-CLASSIFICATION,SUBPROCESSORS,RETENTION-POLICY}.md`. |
| `auth` | `auth`, `auth/mfa`, `roles`, `permissions` | Staff authentication, MFA (TOTP), roles and permissions. See [SECURITY.md](SECURITY.md). |

## 9. Cross-module dependencies worth knowing

- `subscription-billing` is imported by almost every tenant module, because it owns the access and feature guards. `payments` and `subscription-billing` depend on each other through `PaymentsCoreModule` to avoid a cycle.
- `ai` imports the booking stack (`appointment`, `scheduling`, `public-booking`, `crm`, `payments`), because its tools perform real bookings. Those writes run as `ai-bot-actor`.
- `whatsapp` imports `ai-orchestrator`, `ai` and `notifications`, because inbound messages may be answered by the AI and template sends serve notifications.
- `consultation-sales` and `attribution` depend only on the database, so both writers and readers can import them without cycles.
