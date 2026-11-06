/**
 * WhatsApp template review lifecycle. `WhatsappTemplate.status` is a free
 * `varchar` in the finalized schema, so these are app-defined (no DB enum).
 */
export const WHATSAPP_TEMPLATE_STATUS = {
  DRAFT: 'draft',
  PENDING_REVIEW: 'pending_review',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  /**
   * Meta paused the template (quality / rate-limiting). Temporary — Meta lifts
   * it by itself — but NOT sendable meanwhile. Kept distinct from `disabled`
   * because the user's action differs: wait versus edit-and-resubmit.
   */
  PAUSED: 'paused',
  DISABLED: 'disabled',
} as const;

export type WhatsappTemplateStatus =
  (typeof WHATSAPP_TEMPLATE_STATUS)[keyof typeof WHATSAPP_TEMPLATE_STATUS];

export const WHATSAPP_TEMPLATE_STATUSES: WhatsappTemplateStatus[] =
  Object.values(WHATSAPP_TEMPLATE_STATUS);

/**
 * How old a mirror row's last Meta reconciliation may be before the UI must
 * call its status "needs refresh" rather than present it as current. Webhooks
 * are the fast path; this bounds how long a missed/delayed webhook can leave a
 * wrong status looking authoritative.
 */
export const WHATSAPP_TEMPLATE_STALE_AFTER_MS = 6 * 60 * 60_000;

/**
 * The trusted data a template placeholder may be bound to. Values are resolved
 * SERVER-SIDE from the appointment / clinic / customer rows at send time — never
 * taken from a request — and the catalogue is deliberately small: nothing here
 * is clinical (no diagnosis, no service/specialty, no price), so a template
 * cannot be wired to leak more than a reminder needs.
 */
export const WHATSAPP_TEMPLATE_VARIABLE_SOURCE = {
  PATIENT_NAME: 'patient_name',
  CLINIC_NAME: 'clinic_name',
  BRANCH_NAME: 'branch_name',
  DOCTOR_NAME: 'doctor_name',
  APPOINTMENT_DATE: 'appointment_date',
  APPOINTMENT_TIME: 'appointment_time',
  CANCEL_URL: 'cancel_url',
  RESCHEDULE_URL: 'reschedule_url',
  /** First word of the patient's name only — the library templates greet by first name. */
  PATIENT_FIRST_NAME: 'patient_first_name',
  /**
   * The opaque single-use secret (last path segment) of the reschedule link, for
   * a dynamic URL button `https://…/appointment-action/{{1}}`. Never a full URL,
   * never a name: Meta appends exactly this to the button's fixed base.
   */
  RESCHEDULE_TOKEN: 'reschedule_token',
} as const;

/**
 * A clinic-typed constant bound to a placeholder (e.g. the offer text of a
 * promotion), stored in the same `variable_mapping` string slot as
 * `fixed:<value>`. It keeps the jsonb shape (`Record<string,string>`) unchanged
 * so no migration or reader needs to learn a second form.
 */
export const WHATSAPP_FIXED_SOURCE_PREFIX = 'fixed:';
export const WHATSAPP_FIXED_VALUE_MAX = 100;

export function isFixedSource(source: unknown): source is string {
  return (
    typeof source === 'string' &&
    source.startsWith(WHATSAPP_FIXED_SOURCE_PREFIX)
  );
}

/** The constant behind a `fixed:` source, or `undefined` when it is not one / is blank. */
export function fixedSourceValue(source: unknown): string | undefined {
  if (!isFixedSource(source)) return undefined;
  const value = source.slice(WHATSAPP_FIXED_SOURCE_PREFIX.length).trim();
  return value.length > 0 ? value : undefined;
}

/**
 * Mapping key for the Nth URL button's parameter (`button_0`). Body
 * placeholders are `1…n`, so the two namespaces can never collide.
 */
export const WHATSAPP_BUTTON_PARAM_PREFIX = 'button_';

export type WhatsappTemplateVariableSource =
  (typeof WHATSAPP_TEMPLATE_VARIABLE_SOURCE)[keyof typeof WHATSAPP_TEMPLATE_VARIABLE_SOURCE];

export const WHATSAPP_TEMPLATE_VARIABLE_SOURCES: WhatsappTemplateVariableSource[] =
  Object.values(WHATSAPP_TEMPLATE_VARIABLE_SOURCE);

/** Template-library bookkeeping (see `template-library/`). */
export const WHATSAPP_LIBRARY_KEY_MAX = 64;

/**
 * Audit trail (`audit_logs.action`) for template changes a clinic owner makes.
 * Written by `WhatsappTemplateService` / `WhatsappTemplateLibraryService` and
 * surfaced on the clinic Activity page via `activity-allowlist.ts`. Values are
 * ids, statuses and categories only — never component text or phone numbers.
 */
export const WHATSAPP_TEMPLATE_AUDIT_ACTION = {
  LIBRARY_ADOPTED: 'whatsapp.template.library_adopted',
  LIBRARY_UPDATED: 'whatsapp.template.library_updated',
  SUBMITTED: 'whatsapp.template.submitted',
  RESUBMITTED: 'whatsapp.template.resubmitted',
  MAPPING_CHANGED: 'whatsapp.template.mapping_changed',
} as const;

/**
 * Message delivery lifecycle. There is no WhatsApp *message* table in the
 * finalized schema, so sends are recorded on `notification_logs`
 * (channel = WHATSAPP) — these strings are written to `notification_logs.status`.
 */
export const WHATSAPP_DELIVERY_STATUS = {
  QUEUED: 'QUEUED',
  /**
   * Claimed by the worker, send in flight (gap-closure pass — see
   * docs/CACHING_QUEUES_AUDIT.md §0.8.11). The atomic QUEUED -> SENDING
   * transition is what makes a redelivered `whatsapp.send` job a safe no-op
   * instead of a duplicate send — this queue has no other idempotency guard.
   */
  SENDING: 'SENDING',
  SENT: 'SENT',
  DELIVERED: 'DELIVERED',
  READ: 'READ',
  FAILED: 'FAILED',
} as const;

export type WhatsappDeliveryStatus =
  (typeof WHATSAPP_DELIVERY_STATUS)[keyof typeof WHATSAPP_DELIVERY_STATUS];

/**
 * How long a claimed (SENDING) send is honored before it is treated as
 * abandoned and reclaimable (gap-closure pass — see
 * docs/CACHING_QUEUES_AUDIT.md §0.8.5). Must comfortably exceed a real Meta
 * Cloud API call's worst-case latency, so a still-in-flight send is never
 * reclaimed out from under itself — only a claim whose owning worker crashed
 * (or was killed) before ever writing a terminal SENT/FAILED status.
 */
export const WHATSAPP_SENDING_STALE_MS = 5 * 60_000;

/**
 * WhatsApp account mode (hybrid SaaS model). A branch may have BOTH:
 *  - a PLATFORM account (the shared SaaS number), and
 *  - a CUSTOM account (the clinic's own WhatsApp number).
 * Routing prefers CUSTOM and falls back to PLATFORM. Stored on
 * `WhatsappAccount.mode` (app-defined varchar, no DB enum).
 */
export const WHATSAPP_ACCOUNT_MODE = {
  PLATFORM: 'PLATFORM',
  CUSTOM: 'CUSTOM',
} as const;

export type WhatsappAccountMode =
  (typeof WHATSAPP_ACCOUNT_MODE)[keyof typeof WHATSAPP_ACCOUNT_MODE];

export const WHATSAPP_ACCOUNT_MODES: WhatsappAccountMode[] = Object.values(
  WHATSAPP_ACCOUNT_MODE,
);

/**
 * Delivery provider backing a WhatsApp account. Only Meta's Cloud API is
 * implemented; the column exists so a future BSP (Twilio / 360dialog) can be
 * added without another migration, and so the provider strategy has something
 * concrete to switch on.
 */
export const WHATSAPP_PROVIDER = {
  META_CLOUD: 'META_CLOUD',
} as const;

export type WhatsappProvider =
  (typeof WHATSAPP_PROVIDER)[keyof typeof WHATSAPP_PROVIDER];

export const WHATSAPP_PROVIDERS: WhatsappProvider[] =
  Object.values(WHATSAPP_PROVIDER);

/**
 * Lifecycle of a tenant's connection to Meta. Distinct from `is_active` (the
 * operator's on/off switch): a connection can be CONNECTED but switched off, or
 * left active but become EXPIRED/REVOKED behind our back. Keeping the two apart
 * is what lets the UI say "reconnect" instead of "enable".
 */
export const WHATSAPP_CONNECTION_STATUS = {
  /** Embedded Signup started but never completed. */
  PENDING: 'PENDING',
  /** Token valid, WABA subscribed to the platform webhook — usable. */
  CONNECTED: 'CONNECTED',
  /** Token expired — the clinic must reconnect. */
  EXPIRED: 'EXPIRED',
  /** Token rejected by Meta (revoked/invalidated) — the clinic must reconnect. */
  REVOKED: 'REVOKED',
  /** Explicitly disconnected by the clinic or the platform. */
  DISCONNECTED: 'DISCONNECTED',
} as const;

export type WhatsappConnectionStatus =
  (typeof WHATSAPP_CONNECTION_STATUS)[keyof typeof WHATSAPP_CONNECTION_STATUS];

export const WHATSAPP_CONNECTION_STATUSES: WhatsappConnectionStatus[] =
  Object.values(WHATSAPP_CONNECTION_STATUS);

/**
 * Meta template categories. Meta rejects anything outside this set, and the
 * category also decides pricing and the review bar, so it is validated rather
 * than accepted as free text (the column stays varchar for forward
 * compatibility if Meta adds one).
 */
export const WHATSAPP_TEMPLATE_CATEGORIES = [
  'UTILITY',
  'MARKETING',
  'AUTHENTICATION',
] as const;
export type WhatsappTemplateCategory =
  (typeof WHATSAPP_TEMPLATE_CATEGORIES)[number];

/** Component types Meta accepts on a template. Media headers are not implemented. */
export const WHATSAPP_TEMPLATE_COMPONENT_TYPES = [
  'HEADER',
  'BODY',
  'FOOTER',
  'BUTTONS',
] as const;
export type WhatsappTemplateComponentType =
  (typeof WHATSAPP_TEMPLATE_COMPONENT_TYPES)[number];

/** Button types Meta accepts on a BUTTONS component. */
export const WHATSAPP_TEMPLATE_BUTTON_TYPES = [
  'QUICK_REPLY',
  'URL',
  'PHONE_NUMBER',
] as const;
export type WhatsappTemplateButtonType =
  (typeof WHATSAPP_TEMPLATE_BUTTON_TYPES)[number];

/**
 * Meta template name rule: lower-case letters, digits and underscores only.
 * Enforced here because Meta's rejection for a bad name is opaque, and the user
 * is still looking at the form when we can say so plainly.
 */
export const WHATSAPP_TEMPLATE_NAME_PATTERN = /^[a-z0-9_]+$/;

/**
 * Meta language code shape: `en`, `ar`, `en_US`, `pt_BR`, `zh_CN`.
 *
 * A FORMAT check, not a whitelist of Meta's ~80 codes: the list changes without
 * notice, and rejecting a code Meta actually supports would be a worse failure
 * than letting Meta reject an invalid one with its own message. Whatever is
 * stored here is what `MetaWhatsappProvider.send` later puts in
 * `template.language.code`, so create and send always agree.
 */
export const WHATSAPP_TEMPLATE_LANGUAGE_PATTERN = /^[a-z]{2,3}(_[A-Z]{2})?$/;

/**
 * Coexistence (Feature: WhatsApp Business App Coexistence). `STANDARD` is the
 * existing Embedded Signup flow (a fresh/managed Cloud API number). `COEXISTENCE`
 * is Meta's "link an existing WhatsApp Business App number" flow — the number
 * stays registered/usable in the WhatsApp Business App, and history/state sync
 * runs via `smb_app_data` instead of the usual phone-number registration path.
 * Stored on `WhatsappAccount.onboarding_type`.
 */
export const WHATSAPP_ONBOARDING_TYPE = {
  STANDARD: 'STANDARD',
  COEXISTENCE: 'COEXISTENCE',
} as const;

export type WhatsappOnboardingType =
  (typeof WHATSAPP_ONBOARDING_TYPE)[keyof typeof WHATSAPP_ONBOARDING_TYPE];

export const WHATSAPP_ONBOARDING_TYPES: WhatsappOnboardingType[] =
  Object.values(WHATSAPP_ONBOARDING_TYPE);

/**
 * Lifecycle of ONE coexistence sync operation (`smb_app_state_sync` or
 * `history` — see `WhatsappCoexistenceSyncService`). `PENDING` is the default
 * (never triggered yet); `IN_PROGRESS` means the outbound `smb_app_data`
 * POST succeeded and the platform is waiting on Meta's confirming webhook
 * (`smb_app_state_sync`/`history` inbound event); `COMPLETED` is set by that
 * webhook, never by the POST itself — the POST only proves Meta ACCEPTED the
 * request, not that the sync finished. This is what makes "do not re-run a
 * completed sync" and "each sync exactly once" checkable from the DB alone.
 */
export const COEXISTENCE_SYNC_STATUS = {
  PENDING: 'PENDING',
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
} as const;

export type CoexistenceSyncStatus =
  (typeof COEXISTENCE_SYNC_STATUS)[keyof typeof COEXISTENCE_SYNC_STATUS];

/**
 * Meta template categories. Meta rejects anything outside this set, and the
 * category also decides pricing and the review bar, so it is validated rather
 * than accepted as free text (the column stays varchar for forward
 * compatibility if Meta adds one).
 */
export const WHATSAPP_TEMPLATE_CATEGORIES = ['UTILITY', 'MARKETING', 'AUTHENTICATION'] as const;
export type WhatsappTemplateCategory = (typeof WHATSAPP_TEMPLATE_CATEGORIES)[number];

/** Component types Meta accepts on a template. Media headers are not implemented. */
export const WHATSAPP_TEMPLATE_COMPONENT_TYPES = ['HEADER', 'BODY', 'FOOTER', 'BUTTONS'] as const;
export type WhatsappTemplateComponentType =
  (typeof WHATSAPP_TEMPLATE_COMPONENT_TYPES)[number];

/** Button types Meta accepts on a BUTTONS component. */
export const WHATSAPP_TEMPLATE_BUTTON_TYPES = ['QUICK_REPLY', 'URL', 'PHONE_NUMBER'] as const;
export type WhatsappTemplateButtonType = (typeof WHATSAPP_TEMPLATE_BUTTON_TYPES)[number];

/**
 * Meta template name rule: lower-case letters, digits and underscores only.
 * Enforced here because Meta's rejection for a bad name is opaque, and the user
 * is still looking at the form when we can say so plainly.
 */
export const WHATSAPP_TEMPLATE_NAME_PATTERN = /^[a-z0-9_]+$/;

/**
 * Meta language code shape: `en`, `ar`, `en_US`, `pt_BR`, `zh_CN`.
 *
 * A FORMAT check, not a whitelist of Meta's ~80 codes: the list changes without
 * notice, and rejecting a code Meta actually supports would be a worse failure
 * than letting Meta reject an invalid one with its own message. Whatever is
 * stored here is what `MetaWhatsappProvider.send` later puts in
 * `template.language.code`, so create and send always agree.
 */
export const WHATSAPP_TEMPLATE_LANGUAGE_PATTERN = /^[a-z]{2,3}(_[A-Z]{2})?$/;

/** Channel marker written to `notification_logs.channel` for WhatsApp sends. */
export const WHATSAPP_CHANNEL = 'WHATSAPP';

/** Recipient-type markers used on `notification_logs.recipient_type`. */
export const WHATSAPP_RECIPIENT_TYPE = {
  CONTACT: 'WHATSAPP_CONTACT',
  CUSTOMER: 'CUSTOMER',
  RAW: 'WA_ID',
} as const;

/**
 * Why the send seam refused BEFORE any provider call. Carried in the error's
 * `publicContext.reason` so a caller can tell "this person must not be messaged"
 * (never retried, never rerouted to another channel) from an ordinary failure.
 */
export const SEND_REFUSAL_REASON = {
  OPTED_OUT: 'OPTED_OUT',
  NO_MARKETING_CONSENT: 'NO_MARKETING_CONSENT',
  CONTENT_POLICY: 'CONTENT_POLICY',
} as const;

export type SendRefusalReason =
  (typeof SEND_REFUSAL_REASON)[keyof typeof SEND_REFUSAL_REASON];
