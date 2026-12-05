import { PERMISSION } from '../../../rbac/rbac.constants';
import {
  NOTIFICATION_CATEGORY,
  NOTIFICATION_PRIORITY,
  NOTIFICATION_SCOPE,
  NOTIFICATION_LOCALES,
  DEFAULT_NOTIFICATION_LOCALE,
  type NotificationCategory,
  type NotificationLocale,
  type NotificationPriority,
  type NotificationScope,
} from './notification-keys';
import {
  platformPermission,
  tenantPermission,
  type RecipientPolicy,
} from './notification-recipient.policy';
import {
  freeAccessExpiryNotificationDedupe,
  freeAccessStartNotificationDedupe,
} from '../../subscription-billing/free-access-notice-keys';
import { trialMessageNotificationDedupe } from '../../subscription-billing/trial-engagement-keys';
import {
  formatCalendarDate,
  formatDaysPhrase,
} from '../../../common/utils/countdown-copy.util';

/**
 * ============================================================================
 *  INTERNAL NOTIFICATION CATALOG — SINGLE SOURCE OF TRUTH
 * ============================================================================
 *
 * Every internal (staff-facing, in-app) notification the platform can produce
 * is declared here, in code, and nowhere else.
 *
 * WHY CODE AND NOT DATABASE ROWS. The outbound patient pipeline is
 * tenant-configured: a clinic authors `notification_templates` and binds them
 * with `notification_rules`. That model is right for patient messaging and
 * wrong here, for one decisive reason — a fresh tenant has ZERO rules and ZERO
 * templates (there is no seeder for either), so under a tenant-rules model
 * every internal notification would be silent until somebody configured it.
 * That is precisely the failure this system exists to fix. A code catalog is
 * always on, needs no setup, cannot be misconfigured into silence, and cannot
 * have its security notifications switched off by a tenant administrator.
 *
 * WHAT A SPEC OWNS. Everything a `notification_rules` row would have owned —
 * activation, recipients, priority, category, dedupe strategy and cooldown —
 * plus the two things that table never modelled: bilingual copy and a
 * mandatory flag. Conditions are ordinary TypeScript in the listener, not an
 * operator DSL, because there is no tenant author to serve one to.
 *
 * WHAT A SPEC DOES NOT OWN. Scheduling. Internal notifications are always
 * immediate; anything time-anchored is produced by an existing repeatable
 * sweep that emits a domain event, which then flows through here like any
 * other. One delivery path, no second scheduler.
 *
 * Invariants are enforced by `notification-catalog.spec.ts`, so a malformed
 * catalog fails CI rather than production.
 */

/** Variables, pre-normalized to display strings. See `renderNotification`. */
export type RenderVars = Readonly<Record<string, string>>;

export interface RenderedNotification {
  title: string;
  body: string;
}

export interface NotificationSpec {
  /** Which clinic-or-platform axis this notification lives on. */
  readonly scope: NotificationScope;
  readonly category: NotificationCategory;
  readonly priority: NotificationPriority;
  /** Who receives it. Executed only by `NotificationRecipientResolver`. */
  readonly recipients: RecipientPolicy;
  /**
   * `true` ⇒ a user preference can never suppress it.
   *
   * Reserved for notifications whose absence would leave someone unable to act
   * on something that materially affects them or their security. Enforced in
   * two independent places (the preferences write path AND the emit path), so
   * a row inserted straight into the database still cannot mute it.
   */
  readonly mandatory: boolean;
  /**
   * Variable names the renderers may read. Declared rather than inferred so
   * the spec test can prove the renderers and the producers agree, and so a
   * missing value becomes a visible placeholder instead of `undefined`.
   */
  readonly variables: readonly string[];
  /**
   * Stable business key for idempotency, or `null` to always insert.
   *
   * Unique PER RECIPIENT (see the migration), so it never needs to embed a
   * tenant or user id. Embedding a coarse time bucket turns it into a
   * cooldown — `HANDOVER_CUSTOMER_REPLIED` uses that so a chatty patient
   * produces one notification per window instead of one per message.
   */
  readonly dedupe: (ctx: NotificationEmitContext) => string | null;
  /** RELATIVE in-app path. The frontend adds origin and locale prefix. */
  readonly link: (ctx: NotificationEmitContext) => string | null;
  readonly entity?: (
    ctx: NotificationEmitContext,
  ) => { type: string; id?: string } | null;
  readonly render: Readonly<
    Record<NotificationLocale, (v: RenderVars) => RenderedNotification>
  >;
}

/**
 * What a producer hands `InternalNotificationService.emit`.
 *
 * `variables` is the only part the renderers see. The rest steers recipient
 * resolution, dedupe and linking.
 */
export interface NotificationEmitContext {
  /** The clinic this concerns. `null` for a platform-scope notification. */
  readonly tenantId: string | null;
  /**
   * Who caused the event, when a user did. Excluded from recipients by
   * default — nobody is notified about their own action.
   */
  readonly actorUserId?: string | null;
  /** Feeds `SPECIFIC_USERS` policies (e.g. the assignee of a handover). */
  readonly targetUserIds?: readonly (string | null | undefined)[];
  readonly variables?: Readonly<Record<string, unknown>>;
  /** Free-form ids the `dedupe`/`link`/`entity` functions read. */
  readonly refs?: Readonly<Record<string, string | null | undefined>>;
}

/** Shown in place of a variable the producer did not supply. */
export const MISSING_VARIABLE_PLACEHOLDER = '—';

/** Longest a free-text preview may be before it is elided. */
const PREVIEW_MAX = 140;

/**
 * Collapses arbitrary user-authored text to a short single-line preview.
 *
 * Notification bodies are rendered as TEXT by the frontend (never as HTML), so
 * this is not an escaping boundary — it exists so a 4,000-character ticket
 * reply does not become a 4,000-character notification row, and so newlines do
 * not break the single-line inbox layout.
 */
export function preview(text: string | null | undefined): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > PREVIEW_MAX ? `${flat.slice(0, PREVIEW_MAX - 1)}…` : flat;
}

const ref = (ctx: NotificationEmitContext, name: string): string | null =>
  ctx.refs?.[name] ?? null;

/** Spec 022 — `MARKETPLACE_LISTING_DECIDED` titles, per decision. */
const LISTING_DECISION_TITLE: Record<
  NotificationLocale,
  Record<string, string>
> = {
  en: {
    APPROVED: 'Your clinic is now listed on ZiyaraBooking',
    REINSTATED: 'Your clinic is listed on ZiyaraBooking again',
    REJECTED: 'Your marketplace listing was not approved',
    CHANGES_REQUESTED: 'Changes requested to your marketplace listing',
    SUSPENDED: 'Your clinic was removed from ZiyaraBooking',
  },
  ar: {
    APPROVED: 'أصبحت عيادتك معروضة في زيارة بوكينج',
    REINSTATED: 'عادت عيادتك للظهور في زيارة بوكينج',
    REJECTED: 'لم تتم الموافقة على ملف عيادتك في السوق',
    CHANGES_REQUESTED: 'مطلوب تعديلات على ملف عيادتك في السوق',
    SUSPENDED: 'تم إيقاف ظهور عيادتك في زيارة بوكينج',
  },
};

/**
 * Spec 022 — the clinic is told about a platform decision on its marketplace listing; its owner
 * also gets an email (`marketplace_listing_decision`). Mandatory: a clinic taken off the
 * marketplace, or asked for changes, must not be able to miss it. Recipients: whoever manages the
 * listing (`marketplace.listing.manage`). `reason` is the admin's note for the clinic.
 */
function listingDecisionSpec(decision: string): NotificationSpec {
  return {
    scope: NOTIFICATION_SCOPE.TENANT,
    category: NOTIFICATION_CATEGORY.ACCOUNT,
    priority: NOTIFICATION_PRIORITY.HIGH,
    recipients: tenantPermission(PERMISSION.MARKETPLACE_LISTING_MANAGE),
    mandatory: true,
    variables: ['reason'],
    dedupe: (ctx) => {
      const eventId = ref(ctx, 'eventId');
      return eventId ? `listing:decided:${eventId}` : null;
    },
    link: () => '/app/settings?tab=marketplace',
    entity: (ctx) => ({ type: 'Tenant', id: ctx.tenantId ?? undefined }),
    render: {
      en: (v) => ({
        title: LISTING_DECISION_TITLE.en[decision],
        body:
          v.reason && v.reason !== MISSING_VARIABLE_PLACEHOLDER
            ? v.reason
            : 'Open your marketplace profile for details.',
      }),
      ar: (v) => ({
        title: LISTING_DECISION_TITLE.ar[decision],
        body:
          v.reason && v.reason !== MISSING_VARIABLE_PLACEHOLDER
            ? v.reason
            : 'افتح ملف عيادتك في السوق لمعرفة التفاصيل.',
      }),
    },
  };
}

// ─────────────────────────────── The catalog ─────────────────────────────── //

/**
 * Phase 1 delivers the SUPPORT family — the reported bug and its mirror image.
 * Later phases append ACCOUNT/SECURITY/BILLING, then APPOINTMENTS/
 * CONVERSATIONS, then SYSTEM. Adding one is: a domain event, an emit, one
 * entry here, one `@OnEvent`. No module learns anything about notifications.
 */
export const NOTIFICATION_CATALOG = {
  /**
   * THE REPORTED BUG. Platform staff reply to a clinic's ticket; before this
   * key existed, `SupportTicketService.addPlatformReply` wrote a
   * `SupportTicketEvent` row and stopped — the clinic found out only if
   * somebody happened to reopen the ticket.
   */
  SUPPORT_TICKET_REPLIED: {
    scope: NOTIFICATION_SCOPE.TENANT,
    category: NOTIFICATION_CATEGORY.SUPPORT,
    priority: NOTIFICATION_PRIORITY.HIGH,
    // Everyone who can read the clinic's tickets — not just the ticket's
    // author, who may be on leave or no longer employed.
    recipients: tenantPermission(PERMISSION.SUPPORT_TICKETS_READ),
    // A support answer is the clinic's only channel to the platform; a user
    // must not be able to mute themselves out of hearing it.
    mandatory: true,
    variables: ['ticketNumber', 'subject', 'responderName', 'preview'],
    // Keyed on the EVENT row, not the ticket: a second reply is genuinely a
    // second notification, but a redelivery of the same reply is not.
    dedupe: (ctx) => {
      const eventId = ref(ctx, 'eventId');
      return eventId ? `ticket:reply:${eventId}` : null;
    },
    link: (ctx) => {
      const ticketId = ref(ctx, 'ticketId');
      return ticketId ? `/app/support?ticket=${ticketId}` : '/app/support';
    },
    entity: (ctx) => ({
      type: 'SupportTicket',
      id: ref(ctx, 'ticketId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: `New reply on ticket ${v.ticketNumber}`,
        body: `${v.responderName} replied to "${v.subject}": ${v.preview}`,
      }),
      ar: (v) => ({
        title: `رد جديد على التذكرة ${v.ticketNumber}`,
        body: `قام ${v.responderName} بالرد على "${v.subject}": ${v.preview}`,
      }),
    },
  },

  /**
   * The clinic must know when support moves a ticket — above all to `resolved`,
   * because only the clinic can then confirm and close it
   * (`closeOwnTicket` requires `status === 'resolved'`), or reopen it.
   */
  SUPPORT_TICKET_STATUS_CHANGED: {
    scope: NOTIFICATION_SCOPE.TENANT,
    category: NOTIFICATION_CATEGORY.SUPPORT,
    priority: NOTIFICATION_PRIORITY.NORMAL,
    recipients: tenantPermission(PERMISSION.SUPPORT_TICKETS_READ),
    mandatory: false,
    variables: ['ticketNumber', 'subject', 'fromStatus', 'toStatus'],
    dedupe: (ctx) => {
      const eventId = ref(ctx, 'eventId');
      return eventId ? `ticket:status:${eventId}` : null;
    },
    link: (ctx) => {
      const ticketId = ref(ctx, 'ticketId');
      return ticketId ? `/app/support?ticket=${ticketId}` : '/app/support';
    },
    entity: (ctx) => ({
      type: 'SupportTicket',
      id: ref(ctx, 'ticketId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: `Ticket ${v.ticketNumber} is now ${v.toStatus}`,
        body: `"${v.subject}" moved from ${v.fromStatus} to ${v.toStatus}.`,
      }),
      ar: (v) => ({
        title: `التذكرة ${v.ticketNumber} أصبحت ${v.toStatus}`,
        body: `تم نقل "${v.subject}" من ${v.fromStatus} إلى ${v.toStatus}.`,
      }),
    },
  },

  /**
   * The mirror gap. Before this key, a new ticket produced NO signal at all
   * unless it happened to be `urgent` — and even then only a counter
   * recomputed by SQL on each dashboard load, which nobody is required to open.
   */
  SUPPORT_TICKET_OPENED: {
    scope: NOTIFICATION_SCOPE.PLATFORM,
    category: NOTIFICATION_CATEGORY.SUPPORT,
    priority: NOTIFICATION_PRIORITY.HIGH,
    recipients: platformPermission(PERMISSION.PLATFORM_SUPPORT_TICKETS_READ),
    mandatory: true,
    variables: ['ticketNumber', 'subject', 'priority', 'clinicName'],
    // One ticket can only be opened once, so the ticket id is the key.
    dedupe: (ctx) => {
      const ticketId = ref(ctx, 'ticketId');
      return ticketId ? `ticket:opened:${ticketId}` : null;
    },
    link: (ctx) => {
      const ticketId = ref(ctx, 'ticketId');
      return ticketId
        ? `/support-desk/tickets/${ticketId}`
        : '/support-desk/tickets';
    },
    entity: (ctx) => ({
      type: 'SupportTicket',
      id: ref(ctx, 'ticketId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: `New ${v.priority} ticket from ${v.clinicName}`,
        body: `${v.ticketNumber}: ${v.subject}`,
      }),
      ar: (v) => ({
        title: `تذكرة جديدة (${v.priority}) من ${v.clinicName}`,
        body: `${v.ticketNumber}: ${v.subject}`,
      }),
    },
  },

  /**
   * A visitor submitted the public Contact Us form. Before this key the only signal was an email
   * to `CONTACT_LEADS_TO` — an env var that no environment template sets — so the enquiry sat in
   * `contact_leads` with nobody told. Recipients are the same set as a new ticket: platform
   * customer service (`platform_support`) and super admin (wildcard).
   */
  CONTACT_LEAD_RECEIVED: {
    scope: NOTIFICATION_SCOPE.PLATFORM,
    category: NOTIFICATION_CATEGORY.SUPPORT,
    priority: NOTIFICATION_PRIORITY.NORMAL,
    recipients: platformPermission(PERMISSION.PLATFORM_SUPPORT_TICKETS_READ),
    // A prospect has no other channel: a muted lead is a lost lead.
    mandatory: true,
    variables: ['senderName', 'subject', 'preview'],
    dedupe: (ctx) => {
      const leadId = ref(ctx, 'leadId');
      return leadId ? `contact-lead:${leadId}` : null;
    },
    link: () => '/support-desk/contact-leads',
    entity: (ctx) => ({
      type: 'ContactLead',
      id: ref(ctx, 'leadId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: `New website enquiry from ${v.senderName}`,
        body: `Subject: ${v.subject} — ${v.preview}`,
      }),
      ar: (v) => ({
        title: `رسالة جديدة من الموقع من ${v.senderName}`,
        body: `الموضوع: ${v.subject} — ${v.preview}`,
      }),
    },
  },

  /** A clinic replying is waiting on support, exactly as support replying is. */
  SUPPORT_TICKET_CUSTOMER_REPLIED: {
    scope: NOTIFICATION_SCOPE.PLATFORM,
    category: NOTIFICATION_CATEGORY.SUPPORT,
    priority: NOTIFICATION_PRIORITY.NORMAL,
    recipients: platformPermission(PERMISSION.PLATFORM_SUPPORT_TICKETS_READ),
    mandatory: false,
    variables: ['ticketNumber', 'clinicName', 'responderName', 'preview'],
    dedupe: (ctx) => {
      const eventId = ref(ctx, 'eventId');
      return eventId ? `ticket:reply:${eventId}` : null;
    },
    link: (ctx) => {
      const ticketId = ref(ctx, 'ticketId');
      return ticketId
        ? `/support-desk/tickets/${ticketId}`
        : '/support-desk/tickets';
    },
    entity: (ctx) => ({
      type: 'SupportTicket',
      id: ref(ctx, 'ticketId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: `${v.clinicName} replied on ticket ${v.ticketNumber}`,
        body: `${v.responderName}: ${v.preview}`,
      }),
      ar: (v) => ({
        title: `ردّت ${v.clinicName} على التذكرة ${v.ticketNumber}`,
        body: `${v.responderName}: ${v.preview}`,
      }),
    },
  },

  /**
   * "Issue not resolved" — the clinic rejecting a resolution. It puts the
   * ticket back in the active queue, so the queue's owners need to know.
   */
  SUPPORT_TICKET_REOPENED: {
    scope: NOTIFICATION_SCOPE.PLATFORM,
    category: NOTIFICATION_CATEGORY.SUPPORT,
    priority: NOTIFICATION_PRIORITY.NORMAL,
    recipients: platformPermission(PERMISSION.PLATFORM_SUPPORT_TICKETS_READ),
    mandatory: false,
    variables: ['ticketNumber', 'subject', 'clinicName'],
    dedupe: (ctx) => {
      const eventId = ref(ctx, 'eventId');
      return eventId ? `ticket:reopened:${eventId}` : null;
    },
    link: (ctx) => {
      const ticketId = ref(ctx, 'ticketId');
      return ticketId
        ? `/support-desk/tickets/${ticketId}`
        : '/support-desk/tickets';
    },
    entity: (ctx) => ({
      type: 'SupportTicket',
      id: ref(ctx, 'ticketId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: `${v.clinicName} reopened ticket ${v.ticketNumber}`,
        body: `"${v.subject}" was marked as not resolved.`,
      }),
      ar: (v) => ({
        title: `أعادت ${v.clinicName} فتح التذكرة ${v.ticketNumber}`,
        body: `تم وضع علامة "لم يتم الحل" على "${v.subject}".`,
      }),
    },
  },

  // ───────────────────────── Live Agent Handover ─────────────────────────── //

  /**
   * A conversation needs a human — either the patient asked for one
   * (`request_human_handover` / the widget's `ai:handover` socket event), or
   * the assistant told the patient a clinic person would contact them and the
   * backend's own safety net escalated it for them
   * (`AiOrchestratorService.maybeEscalateOnPromisedContact`). Both triggers
   * emit the exact same `HandoverRequestedEvent` through
   * `HandoverRequestService.create()`, so this is the ONE catalog entry for
   * both — see `internal-notification.listener.ts`.
   *
   * Recipients mirror the Agent Inbox's own audience (`ai.handover.read` —
   * Owner/Manager/Receptionist by default), which is exactly who the realtime
   * `ai:handover` broadcast already reaches; this is the durable counterpart
   * for whoever was offline when it fired.
   *
   * No customer name or message content is carried — only the free-text
   * `reason` a caller supplied (already length-bounded via `preview()` at the
   * listener), which is either the patient's own stated reason or nothing at
   * all. Identification is by clicking through to the conversation itself.
   */
  HANDOVER_REQUESTED: {
    scope: NOTIFICATION_SCOPE.TENANT,
    category: NOTIFICATION_CATEGORY.CONVERSATIONS,
    priority: NOTIFICATION_PRIORITY.HIGH,
    recipients: tenantPermission(PERMISSION.AI_HANDOVER_READ),
    // A patient waiting on a human is not something a clinic should be able
    // to silently miss.
    mandatory: true,
    variables: ['reason'],
    // Keyed on the handover id: each genuinely new escalation (explicit or
    // auto-detected) opens its own row, but `HandoverRequestService.create()`
    // now refuses to open a second OPEN handover for the same conversation —
    // so a retried trigger reuses the same id and produces zero extra rows.
    dedupe: (ctx) => {
      const handoverId = ref(ctx, 'handoverId');
      return handoverId ? `handover:requested:${handoverId}` : null;
    },
    link: (ctx) => {
      const conversationId = ref(ctx, 'conversationId');
      return conversationId
        ? `/app/conversations?conversationId=${conversationId}`
        : '/app/conversations';
    },
    entity: (ctx) => ({
      type: 'Conversation',
      id: ref(ctx, 'conversationId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: 'A patient needs a human agent',
        body:
          v.reason !== MISSING_VARIABLE_PLACEHOLDER
            ? v.reason
            : 'A conversation was escalated to a human agent and needs your attention.',
      }),
      ar: (v) => ({
        title: 'يحتاج مريض إلى موظف بشري',
        body:
          v.reason !== MISSING_VARIABLE_PLACEHOLDER
            ? v.reason
            : 'تم تحويل محادثة إلى موظف بشري وتحتاج إلى انتباهك.',
      }),
    },
  },

  /**
   * Migrated from `admin_notifications`, which this replaces as the platform
   * feed. It was that table's ONLY producer, and its read state was global
   * across all administrators — one admin reading it cleared everyone's badge.
   * Here each recipient gets their own row and their own read state.
   */
  VERIFICATION_SUBMITTED: {
    scope: NOTIFICATION_SCOPE.PLATFORM,
    category: NOTIFICATION_CATEGORY.ACCOUNT,
    priority: NOTIFICATION_PRIORITY.NORMAL,
    // `tenants.manage` is held only by super_admin, via the ALL_PERMISSIONS
    // wildcard — which `role-permissions.seed.ts` expands into concrete
    // `role_permissions` rows, so the resolver's permission join finds it with
    // no wildcard special-casing.
    recipients: platformPermission(PERMISSION.TENANTS_MANAGE),
    mandatory: false,
    variables: ['clinicName'],
    // A clinic can resubmit after a rejection, so this is keyed on the
    // submission rather than the clinic — but only one submission can be
    // awaiting review at a time, so the clinic id is the right grain.
    dedupe: (ctx) =>
      ctx.tenantId ? `tenant:verif_submitted:${ctx.tenantId}` : null,
    link: (ctx) =>
      ctx.tenantId ? `/platform/tenants/${ctx.tenantId}` : '/platform/tenants',
    entity: (ctx) => ({ type: 'Tenant', id: ctx.tenantId ?? undefined }),
    render: {
      en: (v) => ({
        title: `${v.clinicName} submitted verification`,
        body: `${v.clinicName} has uploaded all required documents and is awaiting review.`,
      }),
      ar: (v) => ({
        title: `قدّمت ${v.clinicName} طلب التحقق`,
        body: `رفعت ${v.clinicName} جميع المستندات المطلوبة وهي بانتظار المراجعة.`,
      }),
    },
  },

  /**
   * A super admin comped the clinic (`FreeAccessOverrideService.grant`, with
   * `notifyClinic: true`). Sent once per override row — see
   * `free-access-notice-keys.ts` for why the dedupe is keyed on the override
   * id alone (one start notice per grant, ever).
   *
   * Emitted directly by `FreeAccessNoticeService.deliver()` (worker-only,
   * `subscription-billing/free-access-notice.service.ts`), NOT through
   * `internal-notification.listener.ts` like every other key here — the
   * deliberate exception documented in the free-access lifecycle plan §8, so
   * the sweep job can inspect `EmitResult.error` and retry the whole delivery
   * (in-app + email) as one unit instead of firing an event nothing awaits.
   */
  FREE_ACCESS_STARTED: {
    scope: NOTIFICATION_SCOPE.TENANT,
    category: NOTIFICATION_CATEGORY.BILLING,
    priority: NOTIFICATION_PRIORITY.NORMAL,
    // Whoever can act on billing — same holder as the expiry warning below.
    recipients: tenantPermission(PERMISSION.SUBSCRIPTION_MANAGE),
    // Access loss/gain is never something a user should be able to mute.
    mandatory: true,
    variables: ['clinicName', 'endsAt', 'durationDays'],
    dedupe: (ctx) => {
      const overrideId = ref(ctx, 'overrideId');
      return overrideId ? freeAccessStartNotificationDedupe(overrideId) : null;
    },
    link: () => '/app/billing',
    entity: (ctx) => ({
      type: 'FreeAccessOverride',
      id: ref(ctx, 'overrideId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: 'Free access started',
        body: `${v.clinicName}'s access is now free. Duration: ${v.durationDays}. Ends: ${v.endsAt}.`,
      }),
      ar: (v) => ({
        title: 'بدأ الوصول المجاني',
        body: `أصبح وصول ${v.clinicName} مجانيًا الآن. المدة: ${v.durationDays}. تاريخ الانتهاء: ${v.endsAt}.`,
      }),
    },
  },

  /**
   * The rolling-48h expiry warning (`FreeAccessNoticeService.sweepExpiring`).
   * Dedupe is keyed on `(overrideId, endsAt)` — see `free-access-notice-keys.ts`
   * — so extending the override re-arms exactly one new warning instead of
   * either colliding with an already-delivered one or firing twice.
   */
  FREE_ACCESS_EXPIRING: {
    scope: NOTIFICATION_SCOPE.TENANT,
    category: NOTIFICATION_CATEGORY.BILLING,
    priority: NOTIFICATION_PRIORITY.HIGH,
    recipients: tenantPermission(PERMISSION.SUBSCRIPTION_MANAGE),
    mandatory: true,
    variables: ['endsAt', 'daysRemaining'],
    dedupe: (ctx) => {
      const overrideId = ref(ctx, 'overrideId');
      const endsAt = ref(ctx, 'endsAt');
      return overrideId && endsAt
        ? freeAccessExpiryNotificationDedupe(overrideId, new Date(endsAt))
        : null;
    },
    link: () => '/app/billing',
    entity: (ctx) => ({
      type: 'FreeAccessOverride',
      id: ref(ctx, 'overrideId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: 'Free access is ending soon',
        body: `Your free access ends on ${v.endsAt} (${v.daysRemaining} day(s) remaining). Subscribe to keep uninterrupted access.`,
      }),
      ar: (v) => ({
        title: 'الوصول المجاني على وشك الانتهاء',
        body: `ينتهي وصولك المجاني في ${v.endsAt} (متبقٍ ${v.daysRemaining} يوم). اشترك للحفاظ على الوصول دون انقطاع.`,
      }),
    },
  },

  /**
   * The free-trial family. All three are emitted by `TrialEngagementService.
   * deliver()` (worker-only, `subscription-billing/trial-engagement.service.ts`)
   * straight from a BullMQ job — NOT by `internal-notification.listener.ts` — for
   * the same reason as the free-access keys above: the job can inspect
   * `EmitResult.error` and retry the whole delivery as one unit.
   *
   * Dedupe is `trial:msg:<ledger row id>` — one notification per recipient per
   * logical message, ever. The `endsOn` variable is a `YYYY-MM-DD` calendar date
   * already resolved in the clinic's time zone; each renderer formats it for the
   * READER's locale.
   */
  TRIAL_STARTED: {
    scope: NOTIFICATION_SCOPE.TENANT,
    category: NOTIFICATION_CATEGORY.BILLING,
    priority: NOTIFICATION_PRIORITY.NORMAL,
    recipients: tenantPermission(PERMISSION.SUBSCRIPTION_MANAGE),
    // The start of the clock a clinic's access depends on — never mutable.
    mandatory: true,
    variables: ['clinicName', 'endsOn', 'daysRemaining'],
    dedupe: (ctx) => {
      const messageId = ref(ctx, 'messageId');
      return messageId ? trialMessageNotificationDedupe(messageId) : null;
    },
    link: () => '/app/dashboard',
    entity: (ctx) => ({
      type: 'TrialEngagementMessage',
      id: ref(ctx, 'messageId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: 'Your free trial has started',
        body: `Welcome, ${v.clinicName}! You have ${formatDaysPhrase('en', v.daysRemaining)} to explore everything and get set up. Your trial ends on ${formatCalendarDate('en', v.endsOn)}.`,
      }),
      ar: (v) => ({
        title: 'بدأت فترتك التجريبية المجانية',
        body: `أهلًا بك في ${v.clinicName}! لديك ${formatDaysPhrase('ar', v.daysRemaining)} لاستكشاف الميزات وإعداد عيادتك. تنتهي الفترة التجريبية في ${formatCalendarDate('ar', v.endsOn)}.`,
      }),
    },
  },

  TRIAL_FOLLOW_UP: {
    scope: NOTIFICATION_SCOPE.TENANT,
    category: NOTIFICATION_CATEGORY.TRIAL,
    priority: NOTIFICATION_PRIORITY.NORMAL,
    recipients: tenantPermission(PERMISSION.SUBSCRIPTION_MANAGE),
    // The one optional message of the family: a satisfaction nudge.
    mandatory: false,
    variables: ['daysRemaining'],
    dedupe: (ctx) => {
      const messageId = ref(ctx, 'messageId');
      return messageId ? trialMessageNotificationDedupe(messageId) : null;
    },
    link: () => '/app/trial-feedback',
    entity: (ctx) => ({
      type: 'TrialEngagementMessage',
      id: ref(ctx, 'messageId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: `${formatDaysPhrase('en', v.daysRemaining)} left in your free trial`,
        body: 'How is it going so far? Tell us how satisfied you are — it takes under a minute.',
      }),
      ar: (v) => ({
        title: `متبقٍ ${formatDaysPhrase('ar', v.daysRemaining)} في فترتك التجريبية`,
        body: 'كيف تجري الأمور حتى الآن؟ أخبرنا بمدى رضاك — لن يستغرق ذلك أكثر من دقيقة.',
      }),
    },
  },

  /**
   * Day 7 of the clinic's automatic trial (owner decision D4). Optional — a
   * check-in, not a deadline — so it lives in the mutable TRIAL category like the
   * follow-up, but with NO satisfaction link: a clinic trial has no feedback record.
   */
  TRIAL_REMINDER: {
    scope: NOTIFICATION_SCOPE.TENANT,
    category: NOTIFICATION_CATEGORY.TRIAL,
    priority: NOTIFICATION_PRIORITY.NORMAL,
    recipients: tenantPermission(PERMISSION.SUBSCRIPTION_MANAGE),
    mandatory: false,
    variables: ['daysRemaining'],
    dedupe: (ctx) => {
      const messageId = ref(ctx, 'messageId');
      return messageId ? trialMessageNotificationDedupe(messageId) : null;
    },
    link: () => '/app/dashboard',
    entity: (ctx) => ({
      type: 'TrialEngagementMessage',
      id: ref(ctx, 'messageId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: `${formatDaysPhrase('en', v.daysRemaining)} left in your free trial`,
        body: 'Make the most of it — set up your services, invite your team and take bookings. You can choose a plan whenever you are ready.',
      }),
      ar: (v) => ({
        title: `متبقٍ ${formatDaysPhrase('ar', v.daysRemaining)} في فترتك التجريبية`,
        body: 'استفد منها — جهّز خدماتك وادعُ فريقك واستقبل الحجوزات. يمكنك اختيار باقة في أي وقت.',
      }),
    },
  },

  /**
   * The clinic's automatic trial has ended and the clinic is locked (owner
   * decision D4: "trial ended — subscribe now"). Mandatory: it is the notice of
   * the lock itself, and it points at the one place that can lift it.
   */
  TRIAL_ENDED: {
    scope: NOTIFICATION_SCOPE.TENANT,
    category: NOTIFICATION_CATEGORY.BILLING,
    priority: NOTIFICATION_PRIORITY.HIGH,
    recipients: tenantPermission(PERMISSION.SUBSCRIPTION_MANAGE),
    mandatory: true,
    variables: ['endsOn'],
    dedupe: (ctx) => {
      const messageId = ref(ctx, 'messageId');
      return messageId ? trialMessageNotificationDedupe(messageId) : null;
    },
    link: () => '/app/billing',
    entity: (ctx) => ({
      type: 'TrialEngagementMessage',
      id: ref(ctx, 'messageId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: 'Your free trial has ended',
        body: `Your trial ended on ${formatCalendarDate('en', v.endsOn)} and your clinic is locked. Subscribe now to get back in — your data is kept safe.`,
      }),
      ar: (v) => ({
        title: 'انتهت فترتك التجريبية',
        body: `انتهت فترتك التجريبية في ${formatCalendarDate('ar', v.endsOn)} وأُقفلت عيادتك. اشترك الآن للعودة — بياناتك محفوظة.`,
      }),
    },
  },

  TRIAL_ENDING: {
    scope: NOTIFICATION_SCOPE.TENANT,
    category: NOTIFICATION_CATEGORY.BILLING,
    priority: NOTIFICATION_PRIORITY.HIGH,
    recipients: tenantPermission(PERMISSION.SUBSCRIPTION_MANAGE),
    // Access is about to lapse — same reasoning as FREE_ACCESS_EXPIRING.
    mandatory: true,
    variables: ['endsOn', 'daysRemaining'],
    dedupe: (ctx) => {
      const messageId = ref(ctx, 'messageId');
      return messageId ? trialMessageNotificationDedupe(messageId) : null;
    },
    link: () => '/app/billing',
    entity: (ctx) => ({
      type: 'TrialEngagementMessage',
      id: ref(ctx, 'messageId') ?? undefined,
    }),
    render: {
      en: (v) => ({
        title: 'Your free trial ends soon',
        body: `${formatDaysPhrase('en', v.daysRemaining)} left — it ends on ${formatCalendarDate('en', v.endsOn)}. Choose a plan to keep your clinic running without interruption.`,
      }),
      ar: (v) => ({
        title: 'فترتك التجريبية على وشك الانتهاء',
        body: `متبقٍ ${formatDaysPhrase('ar', v.daysRemaining)} — تنتهي في ${formatCalendarDate('ar', v.endsOn)}. اختر باقة لتستمر عيادتك دون انقطاع.`,
      }),
    },
  },
  // ───────────────────── Marketplace listing (spec 022) ───────────────────── //

  /**
   * A clinic submitted its ZiyaraBooking marketplace listing for review (spec 022 T033). Same
   * audience and shape as `VERIFICATION_SUBMITTED`: the platform operators who review it.
   */
  MARKETPLACE_LISTING_SUBMITTED: {
    scope: NOTIFICATION_SCOPE.PLATFORM,
    category: NOTIFICATION_CATEGORY.ACCOUNT,
    priority: NOTIFICATION_PRIORITY.NORMAL,
    recipients: platformPermission(PERMISSION.TENANTS_MANAGE),
    mandatory: false,
    variables: ['clinicName'],
    // One per submission (a clinic may resubmit after changes were requested).
    dedupe: (ctx) => {
      const eventId = ref(ctx, 'eventId');
      return eventId ? `listing:submitted:${eventId}` : null;
    },
    link: (ctx) =>
      ctx.tenantId
        ? `/platform/marketplace-listings/${ctx.tenantId}`
        : '/platform/marketplace-listings',
    entity: (ctx) => ({ type: 'Tenant', id: ctx.tenantId ?? undefined }),
    render: {
      en: (v) => ({
        title: `${v.clinicName} submitted its marketplace listing`,
        body: `${v.clinicName} asked to be listed on ZiyaraBooking and is awaiting review.`,
      }),
      ar: (v) => ({
        title: `قدّمت ${v.clinicName} ملفها في السوق`,
        body: `طلبت ${v.clinicName} الظهور في زيارة بوكينج وهي بانتظار المراجعة.`,
      }),
    },
  },

  // The platform decided on the clinic's marketplace listing (spec 022 T033). One key per decision
  // so each title is its own copy; built by `listingDecisionSpec` below the titles table.
  MARKETPLACE_LISTING_APPROVED: listingDecisionSpec('APPROVED'),
  MARKETPLACE_LISTING_REJECTED: listingDecisionSpec('REJECTED'),
  MARKETPLACE_LISTING_CHANGES_REQUESTED:
    listingDecisionSpec('CHANGES_REQUESTED'),
  MARKETPLACE_LISTING_SUSPENDED: listingDecisionSpec('SUSPENDED'),
  MARKETPLACE_LISTING_REINSTATED: listingDecisionSpec('REINSTATED'),
} as const satisfies Record<string, NotificationSpec>;

/** Every catalogued key, typed. Derived from the catalog so it cannot drift. */
export type NotificationKey = keyof typeof NOTIFICATION_CATALOG;

export const NOTIFICATION_KEYS = Object.keys(
  NOTIFICATION_CATALOG,
) as NotificationKey[];

export function isNotificationKey(value: string): value is NotificationKey {
  return Object.prototype.hasOwnProperty.call(NOTIFICATION_CATALOG, value);
}

export function getSpec(key: NotificationKey): NotificationSpec {
  return NOTIFICATION_CATALOG[key];
}

/**
 * Whether a user is allowed to mute a whole category.
 *
 * Derived from the catalog rather than kept as a second hardcoded list, so it
 * can never fall out of step with the `mandatory` flags it describes. A
 * category in which EVERY key is mandatory is not mutable — offering the
 * toggle would promise the user something the emit path would then ignore.
 */
export function isCategoryMutable(category: NotificationCategory): boolean {
  const keys = NOTIFICATION_KEYS.filter(
    (k) => NOTIFICATION_CATALOG[k].category === category,
  );
  return keys.length > 0 && keys.some((k) => !NOTIFICATION_CATALOG[k].mandatory);
}

/** Categories a preferences UI may offer, in a stable order. */
export function mutableCategories(): NotificationCategory[] {
  const seen: NotificationCategory[] = [];
  for (const key of NOTIFICATION_KEYS) {
    const { category } = NOTIFICATION_CATALOG[key];
    if (!seen.includes(category) && isCategoryMutable(category)) {
      seen.push(category);
    }
  }
  return seen;
}

/**
 * Turns raw producer values into the display strings a renderer receives.
 *
 * MISSING-VARIABLE HANDLING, in one place: a declared variable the producer
 * omitted (or set to `null`/`undefined`/`NaN`) renders as `—`. It never
 * renders as `undefined`, an empty gap, or a raw `{{token}}`. Undeclared
 * values are dropped rather than passed through, so a renderer can only ever
 * read what its spec declares.
 */
export function normalizeVariables(
  spec: NotificationSpec,
  raw: Readonly<Record<string, unknown>> | null | undefined,
): RenderVars {
  const out: Record<string, string> = {};
  for (const name of spec.variables) {
    const value = raw?.[name];
    out[name] =
      value === null || value === undefined
        ? MISSING_VARIABLE_PLACEHOLDER
        : stringify(value);
  }
  return out;
}

function stringify(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim() || MISSING_VARIABLE_PLACEHOLDER;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? String(value)
      : MISSING_VARIABLE_PLACEHOLDER;
  }
  if (typeof value === 'boolean') return String(value);
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? MISSING_VARIABLE_PLACEHOLDER
      : value.toISOString();
  }
  try {
    return JSON.stringify(value) ?? MISSING_VARIABLE_PLACEHOLDER;
  } catch {
    return MISSING_VARIABLE_PLACEHOLDER;
  }
}

/**
 * Renders a stored row for one reader.
 *
 * Called at READ time, not write time — which is what lets a single row serve
 * an Arabic and an English reader, and lets a copy fix apply to notifications
 * that already exist.
 *
 * Two fallbacks, because an inbox that renders an empty row is worse than one
 * that renders an approximate row: an unknown locale falls back to English,
 * and a key no longer in the catalog (an old row after a key was renamed or
 * retired) renders a neutral placeholder instead of throwing and taking the
 * whole inbox response down with it.
 */
export function renderNotification(
  key: string,
  locale: NotificationLocale,
  variables: Readonly<Record<string, unknown>> | null | undefined,
): RenderedNotification {
  if (!isNotificationKey(key)) {
    return { title: key, body: '' };
  }
  const spec = NOTIFICATION_CATALOG[key];
  const vars = normalizeVariables(spec, variables);
  const render =
    spec.render[locale] ?? spec.render[DEFAULT_NOTIFICATION_LOCALE];
  return render(vars);
}

/** Exposed for the catalog spec, which asserts every key renders in both. */
export const CATALOG_LOCALES = NOTIFICATION_LOCALES;
