import { JOB, JobName } from './queue.constants';
import { PERMISSION, PermissionSlug } from '../rbac/rbac.constants';
import { FeatureKey } from '../modules/subscription-billing/feature-registry';

/**
 * Per-job-name authorization tier (gap-closure pass — see
 * docs/CACHING_QUEUES_AUDIT.md §0.8.10). Replaces inferring SYSTEM-tier
 * solely from `!data.tenantId`: `tenantId` being null is a payload-shape fact,
 * not a job-type declaration — e.g. `whatsapp.webhookProcess`'s own type
 * allows `tenantId: string | null` even for a real per-tenant job (an inbound
 * event whose `phone_number_id` matched no live account). The OLD blanket rule
 * conflated "no tenant in THIS payload" with "this job type is inherently
 * system-wide" — a future bug that accidentally nulled a real tenant job's
 * `tenantId` would have silently downgraded to unchecked execution instead of
 * failing loudly.
 *
 * Three tiers:
 *  - `system`         — never has a real tenant to check (a platform-wide sweep).
 *  - `tenant`         — ALWAYS carries a real tenantId per its own job-data type;
 *                       a null tenantId at runtime is now a rejection (data
 *                       corruption / misconfiguration), not a silent skip.
 *                       Actor validation still only runs when `actorId` is
 *                       present (many tenant-tier jobs are system-triggered
 *                       within a tenant, with no human actor at all).
 *  - `system-or-tenant` — a job name that GENUINELY serves both roles under
 *                       the same name: several queues fan a null-tenantId
 *                       sweep out into real-tenantId per-tenant jobs of the
 *                       SAME job name (`analytics.aggregate`,
 *                       `analytics.generateReport`, `settlements.process`),
 *                       and `email.send` legitimately has both platform-level
 *                       (no tenant) and tenant-scoped senders. For these,
 *                       tenantId presence decides tenant-vs-system per
 *                       invocation — the same behaviour the old blanket rule
 *                       had, but now an explicit, per-job-name opt-in instead
 *                       of an implicit default applied to every job.
 *
 * `requiredPermission` (optional, only meaningful when an actor IS present):
 * per instruction ("add permission checks only for jobs you actually need"),
 * reviewed every job type for genuine permission-drift risk — an HTTP-triggered
 * enqueue re-validates permission at click time, and most jobs execute
 * promptly after, so re-checking on every job would be unnecessary overhead
 * for a risk that doesn't exist. The one real gap: `workflow.action` — the
 * visual workflow builder lets an admin configure an arbitrary per-action
 * `delayMinutes`, so a job can sit delayed for hours/days after the
 * triggering permission check, executing real side effects (email/WhatsApp/
 * webhook sends) attributed to an actor whose permissions may have been
 * revoked since. No other job type here has an analogous long-delay +
 * side-effect shape. Checked against `PERMISSION.AI_MANAGE` — the SAME
 * permission `WorkflowController` already requires to trigger/manage a
 * workflow (`workflow.controller.ts:81`), reused rather than inventing a new
 * slug. Workflow runs with no human actor (system-triggered, e.g. an
 * appointment-created trigger) are unaffected — the check only runs when an
 * `actorId` is actually present.
 */
export type JobAuthzTier = 'system' | 'tenant' | 'system-or-tenant';

export interface JobAuthzPolicy {
  tier: JobAuthzTier;
  requiredPermission?: PermissionSlug;
  /**
   * The platform capability this job exercises on the tenant's behalf.
   *
   * Background work used to evaluate NOTHING about entitlement — no reference
   * to `AccessControlService` existed anywhere under `src/worker` or
   * `src/queue`, so a queued WhatsApp send, campaign fan-out or AI turn ran for
   * a tenant whose capability was switched off, suspended, or never granted.
   * Naming the capability here makes a job ask the SAME question its HTTP
   * sibling asks at the route.
   *
   * Omit for jobs that are not tenant-scoped work (sweeps, reaps) or whose
   * entitlement is enforced elsewhere on purpose — e.g. webhook delivery of
   * events already produced (gated when the event is ENQUEUED, see
   * `WebhookEventListener`), and inbound integration ingest, which is gated in
   * `IntegrationInboundService` (at receipt AND at apply time) because a
   * worker-level refusal would leave the event row stuck `accepted` for the
   * stale-event sweep to re-enqueue forever.
   */
  featureKey?: FeatureKey;
}

const SYSTEM: JobAuthzPolicy = { tier: 'system' };
const TENANT: JobAuthzPolicy = { tier: 'tenant' };
const SYSTEM_OR_TENANT: JobAuthzPolicy = { tier: 'system-or-tenant' };

export const JOB_AUTHZ_POLICY: Partial<Record<JobName, JobAuthzPolicy>> = {
  [JOB.NOTIFICATIONS_DISPATCH]: {
    tier: 'tenant',
    featureKey: FeatureKey.NOTIFICATIONS,
  },
  [JOB.NOTIFICATIONS_REAP]: SYSTEM,
  // P1.5 (MS-007) — same queue, same capability as NOTIFICATIONS_DISPATCH
  // above: this job only writes the `ScheduledNotification` rows that
  // eventually flow through that exact dispatch path, so it is gated on the
  // same entitlement rather than a new one.
  [JOB.REMINDERS_SCHEDULE]: {
    tier: 'tenant',
    featureKey: FeatureKey.NOTIFICATIONS,
  },
  [JOB.WHATSAPP_SEND]: { tier: 'tenant', featureKey: FeatureKey.WHATSAPP },
  [JOB.WHATSAPP_RETRY]: { tier: 'tenant', featureKey: FeatureKey.WHATSAPP },
  // Own type declares `tenantId: string | null` — null is a legitimate,
  // documented case (event matched no live account), not a bug.
  //
  // NO `featureKey`, DELIBERATELY. This job INGESTS: it stores the customer's
  // inbound message and status updates. Refusing it for an unentitled or
  // suspended clinic would silently destroy real customer messages that the
  // clinic never gets to read once access is restored — a data-loss cure worse
  // than the disease. What the ingested event goes on to DO is gated instead,
  // at the two seams that act: `WhatsappInboundAiService.handleInboundValue`
  // (AI_ASSISTANT + WHATSAPP, checked once per batch),
  // `AiExecutionService` (AI_ASSISTANT, per turn) and
  // `WhatsappMessagingService.sendSession` (WHATSAPP, per outbound reply).
  [JOB.WHATSAPP_WEBHOOK_PROCESS]: SYSTEM_OR_TENANT,
  [JOB.WHATSAPP_MEDIA_DOWNLOAD]: {
    tier: 'tenant',
    featureKey: FeatureKey.WHATSAPP,
  },
  // NO `featureKey`, same reasoning as WHATSAPP_WEBHOOK_PROCESS immediately
  // above: this SYNCS the clinic's own message history/state from Meta — it
  // does not send anything or consume AI/messaging entitlement, and refusing
  // it for a suspended/unentitled tenant would just leave Coexistence synced
  // forever, not protect anything. Always carries a real tenantId (kicked off
  // by an authenticated onboarding call), so `tenant`, not `system-or-tenant`.
  [JOB.WHATSAPP_COEXISTENCE_SYNC]: TENANT,
  // Submits the clinic's templates to ITS OWN WABA at Meta — a WhatsApp
  // capability, so a clinic that lost WhatsApp access is refused here too (the
  // HTTP endpoints that start a run already require it).
  // Daily fan-out over connected accounts: reads account rows only, queues
  // per-tenant jobs, which carry the entitlement check below.
  [JOB.WHATSAPP_TEMPLATE_RECONCILE]: SYSTEM,
  [JOB.WHATSAPP_TEMPLATE_SYNC]: {
    tier: 'tenant',
    featureKey: FeatureKey.WHATSAPP,
  },
  [JOB.WHATSAPP_TEMPLATE_BULK_SUBMIT]: {
    tier: 'tenant',
    featureKey: FeatureKey.WHATSAPP,
  },
  [JOB.CAMPAIGNS_LAUNCH]: { tier: 'tenant', featureKey: FeatureKey.CAMPAIGNS },
  [JOB.CAMPAIGNS_FANOUT_CHUNK]: {
    tier: 'tenant',
    featureKey: FeatureKey.CAMPAIGNS,
  },
  [JOB.CAMPAIGNS_PROCESS_RECIPIENT]: {
    tier: 'tenant',
    featureKey: FeatureKey.CAMPAIGNS,
  },
  [JOB.AI_EXECUTE]: { tier: 'tenant', featureKey: FeatureKey.AI_ASSISTANT },
  [JOB.AI_MEMORY_CLEANUP]: SYSTEM,
  [JOB.AI_TOOL_CALL_RETENTION]: SYSTEM,
  [JOB.AI_BATCH_POLL]: SYSTEM,
  [JOB.AI_QUOTA_RESERVATION_RECOVERY]: SYSTEM,
  // Fans a null-tenantId sweep out into real-tenantId jobs of the SAME name.
  // The sweep (no tenantId) is unchecked; the per-tenant jobs name the ANALYTICS
  // capability so one already queued for a clinic that has since lapsed is
  // refused (TE-10). The sweep also filters at fan-out, see AnalyticsProcessor.
  [JOB.ANALYTICS_AGGREGATE]: {
    tier: 'system-or-tenant',
    featureKey: FeatureKey.ANALYTICS,
  },
  [JOB.ANALYTICS_GENERATE_REPORT]: {
    tier: 'system-or-tenant',
    featureKey: FeatureKey.ANALYTICS,
  },
  [JOB.ANALYTICS_CLEANUP]: SYSTEM,
  // Same fan-out pattern as the analytics sweeps.
  [JOB.SETTLEMENTS_PROCESS]: SYSTEM_OR_TENANT,
  [JOB.SUBSCRIPTIONS_RENEWAL_CHECK]: SYSTEM,
  [JOB.REFUNDS_REAP]: SYSTEM,
  // P2-05. SYSTEM tier on purpose: a purge must still run for a tenant that was suspended or offboarded after
  // the request was written (data-protection erasure may not be blocked by billing/approval state). Safety
  // comes from where the job can originate - only an outbox row written in the same transaction as the
  // authorised deletion - and from the processor re-checking that every key sits under the job's own
  // tenant prefix (StoragePurgeProcessor), not from the tenant-active check.
  // NPHIES (spec 020). Tenant tier: a suspended or unapproved clinic is refused. NO featureKey on purpose: the
  // entitlement, the tenant flag and production_enabled are re-read by the transmit guard at send time, which
  // records TRANSMISSION_DISABLED and leaves the message and its resend budget untouched. A worker-level refusal
  // would instead fail the job and burn BullMQ attempts.
  [JOB.NPHIES_TRANSMIT]: TENANT,
  [JOB.NPHIES_POLL_RUN]: TENANT,
  [JOB.NPHIES_INBOUND_APPLY]: TENANT,
  [JOB.NPHIES_POLL_FANOUT]: SYSTEM,
  [JOB.NPHIES_CERT_EXPIRY_SCAN]: SYSTEM,
  [JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP]: SYSTEM,
  // E-invoicing (spec 021). SYSTEM, though a document belongs to a clinic — DELIBERATELY, like
  // PAYMENTS_OUTCOME: the sale was already made and the law requires it to be reported, so a clinic
  // that was suspended or let its plan lapse in the meantime must not leave it unfiled. The trust
  // anchor is the obligation row: it is re-read by (id, tenantId), and the account, device and
  // environment come from stored rows.
  [JOB.ZATCA_SUBMIT]: SYSTEM,
  [JOB.ZATCA_ARTIFACTS]: SYSTEM,
  [JOB.ZATCA_RECONCILE]: SYSTEM,
  [JOB.STORAGE_PURGE_OBJECT]: SYSTEM,
  [JOB.STORAGE_PURGE_ERASURE]: SYSTEM,
  [JOB.PAYMENTS_RECONCILE]: SYSTEM,
  // Platform-wide, like the sweep above: it reads the gateway's reports for every
  // merchant and records discrepancies. No tenant can trigger it.
  [JOB.PAYMENTS_PROVIDER_RECONCILE]: SYSTEM,
  // Platform-wide sweep over every tenant's unpaid bookings; no tenant can trigger it.
  [JOB.PAYMENTS_EXPIRE_UNPAID_BOOKINGS]: SYSTEM,
  // SYSTEM, though every row carries a tenantId — DELIBERATELY not `tenant`
  // tier. The tenant tier refuses a suspended or unapproved tenant, but this
  // job applies the consequences of money that has ALREADY moved: confirming a
  // booking the patient paid for, or granting an add-on the clinic paid for.
  // Rejecting it permanently because the tenant was suspended in the meantime
  // would leave a captured payment with no booking and no entitlement, with no
  // retry — the in-process event path never made that check either. The payment
  // row itself is the trust anchor: the consumer re-reads it and verifies the
  // tenant id in the payload matches.
  [JOB.PAYMENTS_OUTCOME]: SYSTEM,
  [JOB.PLATFORM_LOG_CLEANUP]: SYSTEM,
  // AUTH-005 retention sweep. SYSTEM, never tenant-scoped: `refresh_tokens`
  // has no tenant column (it hangs off `users`), and the sweep's predicate is
  // purely temporal — there is no per-tenant variant of "this row expired a
  // week ago", and no tenant should be able to trigger it.
  [JOB.PLATFORM_AUTH_TOKEN_CLEANUP]: SYSTEM,
  // Platform-wide retention policy sweep (T-303); no tenant owns it.
  [JOB.PLATFORM_RETENTION_SWEEP]: SYSTEM,
  // Both platform-level (no tenant — e.g. a security alert to a platform
  // admin) and tenant-scoped senders exist under this one job name.
  [JOB.EMAIL_SEND]: SYSTEM_OR_TENANT,
  // Report schedules are platform-level (super-admin), never per-tenant.
  [JOB.USAGE_REPORT_TICK]: SYSTEM,
  [JOB.USAGE_REPORT_RUN]: SYSTEM,
  [JOB.WORKFLOW_RUN]: { tier: 'tenant', featureKey: FeatureKey.AUTOMATIONS },
  [JOB.WORKFLOW_ACTION]: {
    tier: 'tenant',
    requiredPermission: PERMISSION.AI_MANAGE,
    featureKey: FeatureKey.AUTOMATIONS,
  },
  // NO `featureKey`, DELIBERATELY. Outbound webhook delivery ships events that
  // were ALREADY produced by work the tenant was entitled to do at the time.
  // Gating delivery would drop those events on the floor after the fact, which
  // breaks the receiving system's view of the world without preventing
  // anything. Entitlement is instead enforced when the event is ENQUEUED
  // (`WebhookEventListener.deliver` -> `AccessControlService.permitsAutomation`),
  // so a clinic whose access has lapsed stops producing new outbound traffic
  // while what was already queued still ships. Registering the webhook in the
  // first place goes through `@RequireFeature(INTEGRATIONS)` on the HTTP route.
  [JOB.WEBHOOKS_DELIVER]: TENANT,
  [JOB.INTEGRATION_IMPORT]: {
    tier: 'tenant',
    featureKey: FeatureKey.INTEGRATIONS,
  },
  [JOB.INTEGRATION_SYNC]: {
    tier: 'tenant',
    featureKey: FeatureKey.INTEGRATIONS,
  },
  // NO `featureKey` here either, but NOT because ingest is unrestricted: a
  // worker-level `UnrecoverableError` would leave the `integration_inbound_events`
  // row `accepted` and `recoverStale` would re-enqueue it every sweep, forever.
  // `IntegrationInboundService` refuses at receipt and re-checks at apply time,
  // closing the event as REJECTED (`not_entitled`) so it is terminal and visible.
  [JOB.INTEGRATION_INBOUND]: TENANT,
  [JOB.INTEGRATION_RECOVER_STALE]: SYSTEM,
  [JOB.INTEGRATION_PURGE_EXPIRED]: SYSTEM,
  [JOB.CAMPAIGNS_RECOVER_DLQ]: SYSTEM,

  // Spec 014 "Clinic Platform Completion".
  // Same shape as SUBSCRIPTIONS_RENEWAL_CHECK: a single repeatable sweep with
  // no per-invocation tenant identity — billing itself is not feature-gated
  // (FeatureKey.BILLING is `alwaysOn`).
  [JOB.SUBSCRIPTIONS_RENEWAL_BILL]: SYSTEM,
  [JOB.SUBSCRIPTIONS_PENDING_PAYMENT_EXPIRY]: SYSTEM,
  [JOB.ANALYTICS_EXPORT_GENERATE]: {
    tier: 'tenant',
    featureKey: FeatureKey.ANALYTICS,
  },
  // Rendered for one tenant's own invoice; `invoices` maps to PAYMENTS below.
  [JOB.ANALYTICS_INVOICE_DOCUMENT]: {
    tier: 'tenant',
    featureKey: FeatureKey.PAYMENTS,
  },
  [JOB.ANALYTICS_CREDIT_NOTE_DOCUMENT]: {
    tier: 'tenant',
    featureKey: FeatureKey.PAYMENTS,
  },
  [JOB.PLATFORM_WAITLIST_EVALUATE]: {
    tier: 'tenant',
    featureKey: FeatureKey.APPOINTMENTS,
  },
  // Repeatable maintenance sweeps — no per-invocation tenant identity, same
  // registration shape as PLATFORM_LOG_CLEANUP / ANALYTICS_CLEANUP.
  [JOB.PLATFORM_WAITLIST_EXPIRY]: SYSTEM,
  [JOB.PLATFORM_QUEUE_DAY_CLOSE]: SYSTEM,
  [JOB.PLATFORM_EXPORT_EXPIRY]: SYSTEM,
  // Global sweep with no per-invocation tenant identity. Each tenant's
  // `automations` entitlement is checked INSIDE the sweep, and the runs it
  // triggers execute as tenant-tier `workflow.run` jobs (gated again there).
  [JOB.PLATFORM_BIRTHDAY_GREETINGS]: SYSTEM,
  [JOB.PLATFORM_NOTIFICATION_RULES_SWEEP]: SYSTEM,
  [JOB.PLATFORM_CAMPAIGNS_SCHEDULED_LAUNCH]: SYSTEM,
  // The override id is looked up fresh inside `deliver()` — the tenant it
  // belongs to is never trusted from the payload (plan §12).
  [JOB.PLATFORM_FREE_ACCESS_NOTICE]: SYSTEM,
  // Repeatable maintenance sweep — no per-invocation tenant identity, same
  // registration shape as PLATFORM_WAITLIST_EXPIRY / PLATFORM_QUEUE_DAY_CLOSE.
  [JOB.PLATFORM_FREE_ACCESS_EXPIRY_SWEEP]: SYSTEM,
  // The ledger row id is looked up fresh inside `deliver()` — the tenant it
  // belongs to is never trusted from the payload.
  [JOB.PLATFORM_TRIAL_MESSAGE]: SYSTEM,
  // Repeatable sweep — no per-invocation tenant identity.
  [JOB.PLATFORM_TRIAL_ENGAGEMENT_SWEEP]: SYSTEM,
  // Repeatable sweep — no per-invocation tenant identity; the tenant of each
  // claimed promotion comes from its own `services` row.
  [JOB.PLATFORM_SERVICE_PROMOTION_SWEEP]: SYSTEM,
  // Repeatable daily generator — no per-invocation tenant identity; each
  // expense takes its tenant from its own recurring rule row.
  [JOB.PLATFORM_RECURRING_EXPENSES]: SYSTEM,
};

/**
 * Resolves a job's policy. FAIL CLOSED (gap-closure pass — see
 * docs/CACHING_QUEUES_AUDIT.md §0.8.7): an unregistered job name THROWS rather
 * than degrading to a permissive default. The previous version silently fell
 * back to `system-or-tenant` (the old blanket payload-shape inference) for
 * anything missing from the registry — meaning a NEW job type someone forgot
 * to register here would quietly run with the most permissive tier available
 * instead of failing loudly, defeating the entire point of a per-job-name
 * registry. `WorkerAuthorizationService.assertAuthorized` is expected to catch
 * this and reject the job (`UnrecoverableError`, no retry) rather than let it
 * propagate as an unhandled crash.
 */
export function resolveJobAuthzPolicy(jobName: string): JobAuthzPolicy {
  const policy = JOB_AUTHZ_POLICY[jobName as JobName];
  if (!policy) {
    throw new Error(
      `No authorization policy registered for job "${jobName}" in JOB_AUTHZ_POLICY — ` +
        'register an explicit tier in job-authorization.constants.ts before this job type can run.',
    );
  }
  return policy;
}

/**
 * Jobs that SEND something to a patient or spend provider budget on the
 * tenant's behalf — outbound automation.
 *
 * A subscription whose grace window has run out (GRACE_EXPIRED) is a full lock
 * (D2): nothing may be sent or generated for it, so these jobs are refused by
 * the worker gate even in the `shadow` rollout mode (see
 * `WorkerAuthorizationService` and `isBillingRestricted`). Other gated jobs go
 * through the ordinary entitlement denial, like an ended trial.
 *
 * Every member must also carry a `featureKey` in {@link JOB_AUTHZ_POLICY}
 * (pinned in `job-entitlement-coverage.spec.ts`): the gate reads the
 * restriction off the decision it already resolves for that capability.
 */
export const OUTBOUND_JOBS: ReadonlySet<JobName> = new Set<JobName>([
  JOB.NOTIFICATIONS_DISPATCH,
  JOB.REMINDERS_SCHEDULE,
  JOB.WHATSAPP_SEND,
  JOB.WHATSAPP_RETRY,
  JOB.CAMPAIGNS_LAUNCH,
  JOB.CAMPAIGNS_FANOUT_CHUNK,
  JOB.CAMPAIGNS_PROCESS_RECIPIENT,
  JOB.AI_EXECUTE,
  JOB.WORKFLOW_RUN,
  JOB.WORKFLOW_ACTION,
]);
