export enum TenantApprovalStatus {
  PENDING_VERIFICATION = 'PENDING_VERIFICATION',
  PENDING_APPROVAL = 'PENDING_APPROVAL',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  SUSPENDED = 'SUSPENDED',
}

export enum VerificationDocStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}

export enum BillingCycle {
  MONTHLY = 'MONTHLY',
  YEARLY = 'YEARLY',
  CUSTOM = 'CUSTOM',
}

/** Unit for `SubscriptionPlan.custom_cycle_value` when `billing_cycle` is CUSTOM. */
export enum CustomCycleUnit {
  DAY = 'DAY',
  MONTH = 'MONTH',
  YEAR = 'YEAR',
}

export enum SubscriptionStatus {
  TRIAL = 'TRIAL',
  ACTIVE = 'ACTIVE',
  PAST_DUE = 'PAST_DUE',
  CANCELLED = 'CANCELLED',
  SUSPENDED = 'SUSPENDED',
  /** FND-031/M-02 — grace window elapsed with no settlement. New billable/usage-increasing actions refused; read access preserved. */
  GRACE_EXPIRED = 'GRACE_EXPIRED',
  /**
   * Tap migration D2 — a paid subscription exists but its first payment has not
   * been captured yet. NOT usable: access begins only when the invoice settles
   * (`BillingService.settleInvoicePaid`), which moves it to ACTIVE with a period
   * counted from the payment. Only created when the bound provider can take a
   * checkout (`PaymentProvider.supportsCheckout`).
   */
  PENDING_PAYMENT = 'PENDING_PAYMENT',
}

/**
 * What a subscription invoice BUYS (`subscription_invoices.kind`, free-form
 * varchar so a new kind never needs an ALTER). NULL = a legacy invoice issued
 * before the column existed; settling one only marks it PAID, as it always did.
 */
export enum SubscriptionInvoiceKind {
  /** First payment of a new subscription (PENDING_PAYMENT -> ACTIVE). */
  INITIAL = 'INITIAL',
  /** Pay-now plan upgrade, or trial -> paid. Switches the plan on payment. */
  UPGRADE = 'UPGRADE',
  /** The next period of an existing subscription (renewal cycle). */
  RENEWAL = 'RENEWAL',
  /** A lapsed/cancelled subscription coming back (PENDING_PAYMENT -> ACTIVE). */
  REACTIVATION = 'REACTIVATION',
}

/** Collection state of a patient invoice, derived from its payments by `syncInvoiceBalance`. */
export enum InvoicePaymentStatus {
  UNPAID = 'UNPAID',
  PARTIALLY_PAID = 'PARTIALLY_PAID',
  PAID = 'PAID',
  PARTIALLY_REFUNDED = 'PARTIALLY_REFUNDED',
  REFUNDED = 'REFUNDED',
  INSURANCE = 'INSURANCE',
}

/** Where a patient invoice came from. MANUAL = hand-made via POST /invoices. */
export enum InvoiceSource {
  MANUAL = 'MANUAL',
  VISIT = 'VISIT',
  ONLINE_PAYMENT = 'ONLINE_PAYMENT',
}

export enum InvoiceStatus {
  DRAFT = 'DRAFT',
  OPEN = 'OPEN',
  PAID = 'PAID',
  VOID = 'VOID',
  UNCOLLECTIBLE = 'UNCOLLECTIBLE',
  REFUNDED = 'REFUNDED',
}

export enum AppointmentStatus {
  PENDING_PAYMENT = 'PENDING_PAYMENT',
  CONFIRMED = 'CONFIRMED',
  IN_PROGRESS = 'IN_PROGRESS',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED',
  NO_SHOW = 'NO_SHOW',
  RESCHEDULED = 'RESCHEDULED',
}

export enum AppointmentSource {
  PLATFORM = 'PLATFORM',
  WHATSAPP_BOT = 'WHATSAPP_BOT',
  MANUAL = 'MANUAL',
  /**
   * Created by the public AI assistant for an anonymous website visitor, under
   * the clinic tenant resolved server-side from the branch they selected.
   *
   * Distinct from `WHATSAPP_BOT` on purpose: both are AI-created, but they
   * arrive on different channels and a clinic needs to tell them apart. (Every
   * AI booking used to be stamped `WHATSAPP_BOT` regardless of channel.)
   */
  PUBLIC_AI = 'PUBLIC_AI',
}

/**
 * Payment lifecycle of an appointment — a SEPARATE axis from the scheduling
 * `AppointmentStatus`, so "is it paid?" no longer leaks into "is it happening?".
 * The legacy `AppointmentStatus.PENDING_PAYMENT` remains for back-compat but the
 * authoritative payment signal is this field.
 */
export enum AppointmentPaymentStatus {
  UNPAID = 'UNPAID',
  DEPOSIT_PAID = 'DEPOSIT_PAID',
  PAID = 'PAID',
  REFUNDED = 'REFUNDED',
  PARTIALLY_REFUNDED = 'PARTIALLY_REFUNDED',
  /**
   * Payment is handled outside this system entirely — through the patient's
   * health insurance or directly at the clinic — never collected online. Set
   * only when the patient confirmed they have insurance; no online payment is
   * ever expected, so this never transitions to PAID via `applyPaymentOutcome`.
   */
  INSURANCE = 'INSURANCE',
}

export enum PaymentStatus {
  PENDING = 'PENDING',
  PAID = 'PAID',
  FAILED = 'FAILED',
  REFUNDED = 'REFUNDED',
  PARTIALLY_REFUNDED = 'PARTIALLY_REFUNDED',
}

export enum SettlementStatus {
  UNSETTLED = 'UNSETTLED',
  IN_BATCH = 'IN_BATCH',
  SETTLED = 'SETTLED',
}

export enum PayoutStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  PAID = 'PAID',
  FAILED = 'FAILED',
}

/**
 * @deprecated Legacy single-axis campaign status. Superseded by the two
 * orthogonal axes {@link CampaignLifecycle} (business state, on Campaign) and
 * {@link CampaignExecution} (system state, on CampaignRun). Kept exported so the
 * migration can map old rows; no entity column uses it anymore.
 */
export enum CampaignStatus {
  DRAFT = 'DRAFT',
  SCHEDULED = 'SCHEDULED',
  RUNNING = 'RUNNING',
  PAUSED = 'PAUSED',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED',
}

/**
 * BUSINESS state — what the operator intends. Slow-changing, user-driven,
 * audited. Lives on the `campaigns` table.
 */
export enum CampaignLifecycle {
  DRAFT = 'DRAFT', // being edited
  SCHEDULED = 'SCHEDULED', // approved, waiting for scheduled_at
  ACTIVE = 'ACTIVE', // operator wants it sending
  PAUSED = 'PAUSED', // operator hit pause
  ARCHIVED = 'ARCHIVED', // soft-hidden / cancelled-and-closed
}

/**
 * SYSTEM state — what the engine is doing for a single run. Fast-changing,
 * worker-driven, derived. Lives on the `campaign_runs` table.
 */
export enum CampaignExecution {
  IDLE = 'IDLE', // not started
  ENQUEUEING = 'ENQUEUEING', // fan-out in progress
  PROCESSING = 'PROCESSING', // recipients in flight
  DRAINING = 'DRAINING', // paused/cancelled, finishing in-flight
  COMPLETED = 'COMPLETED', // all recipients terminal
  FAILED = 'FAILED', // aborted (tenant suspended, provider revoked, …)
}

export enum CampaignType {
  BIRTHDAY = 'BIRTHDAY',
  HOLIDAY = 'HOLIDAY',
  REACTIVATION = 'REACTIVATION',
  PROMOTION = 'PROMOTION',
  CUSTOM = 'CUSTOM',
}

/**
 * @deprecated Legacy single-column recipient status. Replaced by the split
 * {@link RecipientProcessing} (worker-owned) + {@link RecipientDelivery}
 * (webhook-owned). Kept exported for migration mapping only.
 */
export enum RecipientStatus {
  QUEUED = 'QUEUED',
  SENT = 'SENT',
  DELIVERED = 'DELIVERED',
  READ = 'READ',
  FAILED = 'FAILED',
  SKIPPED = 'SKIPPED',
}

/**
 * PROCESSING state — owned by the WORKER. "Did we hand it to the provider?"
 */
export enum RecipientProcessing {
  PENDING = 'PENDING', // not yet picked up
  DISPATCHING = 'DISPATCHING', // claimed by a worker, send in progress
  DISPATCHED = 'DISPATCHED', // provider accepted (has provider_ref)
  FAILED = 'FAILED', // permanent processing failure (after retries/DLQ)
  SKIPPED = 'SKIPPED', // business rule excluded it (opt-out, cap, dedup)
}

/**
 * DELIVERY state — owned by PROVIDER WEBHOOKS. "What did the carrier tell us?"
 */
export enum RecipientDelivery {
  NONE = 'NONE', // no provider callback yet
  ACCEPTED = 'ACCEPTED', // provider queued it
  DELIVERED = 'DELIVERED', // reached the device
  READ = 'READ', // opened
  BOUNCED = 'BOUNCED', // hard delivery failure from carrier
}

/** Classification that drives retry behaviour for a failed dispatch. */
export enum FailureClass {
  TRANSIENT = 'TRANSIENT', // retry with backoff (429, 5xx, timeout, reset)
  PERMANENT = 'PERMANENT', // do not retry (invalid number, opt-out, 4xx auth)
}

/** Lifecycle of a transactional-outbox row (state-change → queue publish). */
export enum OutboxStatus {
  PENDING = 'PENDING',
  /**
   * Claimed by a relay instance and mid-publish (Phase 0 — see
   * docs/CACHING_QUEUES_AUDIT.md §0.5 item 5). A row stuck here past the
   * recovery threshold means the relay crashed between claiming and
   * publishing; `OutboxRelayService.recoverStuckPublishing` resets it to
   * PENDING so a later poll retries it. The `dedupe_key` jobId makes a
   * duplicate publish attempt safe either way.
   */
  PUBLISHING = 'PUBLISHING',
  PUBLISHED = 'PUBLISHED',
  FAILED = 'FAILED',
}

/**
 * Spec 014 (Clinic Platform Completion) — what a `PatientActionLink` (S1)
 * authorises. One purpose per link; the token carries no other capability.
 */
export enum PatientActionPurpose {
  CANCEL = 'CANCEL',
  RESCHEDULE = 'RESCHEDULE',
  WAITLIST_OFFER = 'WAITLIST_OFFER',
  /**
   * Spec 022 (T064) — opens the ZiyaraBooking review page for a completed visit. It only shows what
   * the visit was; writing the review still needs an OTP-verified patient session for that phone.
   * The column is a varchar, so no migration.
   */
  REVIEW = 'REVIEW',
}

/**
 * Spec 014 (Clinic Platform Completion) — T019 (FR-C010, FR-R012). Who
 * initiated an appointment cancellation/reschedule. Set server-side by the
 * calling path — NEVER read from a public request body.
 */
export enum AppointmentActionOrigin {
  STAFF = 'STAFF',
  PATIENT = 'PATIENT',
}

/**
 * Spec 014 (Clinic Platform Completion) — T104 (US6, FR-H002). The only
 * clinical entry kinds in scope — no further clinical domain may be added
 * without a spec change.
 */
export enum ClinicalEntryKind {
  NOTE = 'NOTE',
  DIAGNOSIS = 'DIAGNOSIS',
  MEDICATION = 'MEDICATION',
  ALLERGY = 'ALLERGY',
  VITALS = 'VITALS',
}

/**
 * Spec 014 (Clinic Platform Completion) — T155 (US9, data-model.md §1.8/§4).
 * `WaitlistEntry` lifecycle. `OFFERED → WAITING` happens both on offer
 * expiry (FR-W004: the entry survives, the offer does not) and whenever a
 * losing acceptance race leaves the entry's offer non-actionable without an
 * appointment (FR-W011: "the loser ... MUST remain on the waitlist") — see
 * `WaitlistOfferService`.
 */
export enum WaitlistState {
  WAITING = 'WAITING',
  OFFERED = 'OFFERED',
  FULFILLED = 'FULFILLED',
  EXPIRED = 'EXPIRED',
  CANCELLED = 'CANCELLED',
}

/**
 * Spec 014 (Clinic Platform Completion) — T155 (US9, data-model.md §1.9/§4).
 * `WaitlistOffer` lifecycle. `WITHDRAWN` covers every case where the offer
 * itself was never wrong but the slot stopped being available before it was
 * answered — booked directly by someone else (FR-W009), or a sibling offer
 * for the same slot was accepted first (FR-W012).
 */
export enum WaitlistOfferState {
  PENDING = 'PENDING',
  ACCEPTED = 'ACCEPTED',
  DECLINED = 'DECLINED',
  EXPIRED = 'EXPIRED',
  WITHDRAWN = 'WITHDRAWN',
}

/**
 * Spec 014 (Clinic Platform Completion) — T168 (US10, data-model.md
 * §1.10/§4). `QueueEntry` lifecycle:
 * `WAITING → CALLED → IN_CONSULTATION → COMPLETED` (terminal) ·
 * `CALLED → SKIPPED → WAITING` (recall, FR-Q010) ·
 * `WAITING|CALLED → NO_SHOW|CANCELLED` (terminal).
 * Each transition that corresponds to an appointment transition drives it
 * through the EXISTING `AppointmentsService.changeStatus` /
 * `AppointmentsService.cancel` — the appointment transition matrix
 * (`ALLOWED_TRANSITIONS`) is never widened (R10, FR-Q004).
 */
export enum QueueState {
  /**
   * Skipped BEFORE arrival. The patient has not arrived (`arrived_at` is NULL) but
   * the skip is remembered (`moved_to_back_at`) so that once they arrive they
   * join the back of the waiting line. Never called, started or counted.
   */
  NOT_ARRIVED = 'NOT_ARRIVED',
  WAITING = 'WAITING',
  CALLED = 'CALLED',
  IN_CONSULTATION = 'IN_CONSULTATION',
  COMPLETED = 'COMPLETED',
  SKIPPED = 'SKIPPED',
  NO_SHOW = 'NO_SHOW',
  CANCELLED = 'CANCELLED',
}

/**
 * Spec 014 (Clinic Platform Completion) — T179 (US13, data-model.md §1.11).
 * `ExportJob` lifecycle: `PENDING` (queued, not yet claimed) → `RUNNING`
 * (claimed by a worker via a conditional `PENDING → RUNNING` update, T183) →
 * `READY` (file stored) or `FAILED` (with `error`). `READY` transitions to
 * `EXPIRED` once the daily `platform.exportExpiry` sweep deletes the storage
 * object past `expires_at` — deletion happens BEFORE this flip so an
 * `EXPIRED` job never points at retrievable bytes (FR-X010).
 */
export enum ExportJobState {
  PENDING = 'PENDING',
  RUNNING = 'RUNNING',
  READY = 'READY',
  FAILED = 'FAILED',
  EXPIRED = 'EXPIRED',
}

/** Spec 014 (Clinic Platform Completion) — T179/T180 (US13, FR-X003). */
export enum ExportJobFormat {
  XLSX = 'XLSX',
  PDF = 'PDF',
}
