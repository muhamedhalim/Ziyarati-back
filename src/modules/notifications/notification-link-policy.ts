import { AppError, ErrorCode } from '../../common/errors';
import { AppointmentStatus } from '../../entities/enums';
import { WHATSAPP_TEMPLATE_VARIABLE_SOURCE as SRC } from '../whatsapp/whatsapp.constants';
import {
  orderedBodyParameters,
  urlButtonParameters,
} from '../whatsapp/template-variables.util';

/**
 * Which messages may carry a patient "cancel" / "reschedule" link, and when.
 *
 * A link is a single-use credential (`PatientActionLinkService`) for ONE
 * appointment. It is only meaningful in a message about an appointment the
 * patient can still change, so it is offered for the four triggers below and
 * nowhere else: a "your visit was cancelled / completed / missed" message has
 * no appointment left to change, and a payment message has no appointment.
 *
 * Links are issued when the message is SENT (not when it is scheduled), so the
 * one the patient receives is always fresh: a link issued at booking time for
 * a reminder weeks later had already passed its 7-day lifetime, and a moved
 * appointment kept links that expired at the OLD start time.
 */
export const LINK_CAPABLE_TRIGGERS = [
  'appointment.created',
  'appointment.confirmed',
  'appointment.rescheduled',
  'appointment.reminder',
] as const;

/** The per-message variable names a link is delivered under. */
export const LINK_VARIABLE = {
  CANCEL: 'cancelUrl',
  RESCHEDULE: 'rescheduleUrl',
  /** Spec 022 (T064) — ZiyaraBooking review page for a completed visit. */
  REVIEW: 'reviewUrl',
} as const;
export type LinkVariable = (typeof LINK_VARIABLE)[keyof typeof LINK_VARIABLE];

/** The trigger of a Settings → Reminders row (see ReminderSchedulerService). */
const REMINDER_TRIGGER = 'appointment.reminder';

/**
 * The trigger of a post-visit review request row (see ReviewRequestListener,
 * `source_ref` `review-request:{appointmentId}:{minutes}`). It has no rule.
 */
export const REVIEW_REQUEST_TRIGGER = 'appointment.review_request';

/**
 * Spec 022 (T064) — the only messages that may carry a review link: the
 * post-visit review request, and a clinic rule on `appointment.completed`.
 * Unlike cancel / reschedule, a message with no trigger (staff- or
 * workflow-scheduled) may NOT carry one: a review link is only ever offered
 * about a visit that just ended.
 */
export const REVIEW_LINK_TRIGGERS = [
  REVIEW_REQUEST_TRIGGER,
  'appointment.completed',
] as const;

export function triggerSupportsReviewLink(trigger?: string | null): boolean {
  return (
    !!trigger && (REVIEW_LINK_TRIGGERS as readonly string[]).includes(trigger)
  );
}

/** Can this trigger carry this particular link? */
export function triggerSupportsLink(
  trigger: string | null | undefined,
  link: LinkVariable,
): boolean {
  return link === LINK_VARIABLE.REVIEW
    ? triggerSupportsReviewLink(trigger)
    : triggerSupportsLinks(trigger);
}

/**
 * `null`/`undefined` = a message with no rule (scheduled by staff through the
 * API, or by a workflow) — allowed, because it names its appointment
 * explicitly and the appointment is still checked below.
 */
export function triggerSupportsLinks(trigger?: string | null): boolean {
  if (trigger === null || trigger === undefined) return true;
  return (LINK_CAPABLE_TRIGGERS as readonly string[]).includes(trigger);
}

/** The trigger a scheduled row was produced by. */
export function triggerOfRow(row: {
  notification_rule?: { trigger_event?: string | null } | null;
  source_ref?: string | null;
}): string | null {
  if (row.notification_rule?.trigger_event)
    return row.notification_rule.trigger_event;
  if (row.source_ref?.startsWith('appointment-reminder:'))
    return REMINDER_TRIGGER;
  if (row.source_ref?.startsWith('review-request:'))
    return REVIEW_REQUEST_TRIGGER;
  return null;
}

/** Same terminal set the patient cancel / reschedule pages refuse, plus a visit already under way. */
const NOT_ACTIONABLE: ReadonlySet<string> = new Set([
  AppointmentStatus.COMPLETED,
  AppointmentStatus.CANCELLED,
  AppointmentStatus.NO_SHOW,
  AppointmentStatus.IN_PROGRESS,
]);

/** Can the patient still cancel or move this appointment? */
export function appointmentAcceptsLinks(
  appointment: { status?: string | null; start_at?: Date | null },
  now = Date.now(),
): boolean {
  if (!appointment.start_at) return false;
  if (appointment.status && NOT_ACTIONABLE.has(appointment.status))
    return false;
  return new Date(appointment.start_at).getTime() > now;
}

const SOURCE_TO_LINK: Record<string, LinkVariable> = {
  [SRC.CANCEL_URL]: LINK_VARIABLE.CANCEL,
  [SRC.RESCHEDULE_URL]: LINK_VARIABLE.RESCHEDULE,
  // A link button carries only the secret of the reschedule link.
  [SRC.RESCHEDULE_TOKEN]: LINK_VARIABLE.RESCHEDULE,
  [SRC.REVIEW_URL]: LINK_VARIABLE.REVIEW,
  // A link button carries only the secret of the review link.
  [SRC.REVIEW_TOKEN]: LINK_VARIABLE.REVIEW,
};

/** Placeholder names a free-text (email) body may use for a link. */
const TEXT_LINK_NAMES: Record<string, LinkVariable> = {
  cancel_url: LINK_VARIABLE.CANCEL,
  cancelUrl: LINK_VARIABLE.CANCEL,
  reschedule_url: LINK_VARIABLE.RESCHEDULE,
  rescheduleUrl: LINK_VARIABLE.RESCHEDULE,
  review_url: LINK_VARIABLE.REVIEW,
  reviewUrl: LINK_VARIABLE.REVIEW,
};
const TEXT_PLACEHOLDER =
  /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}|\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Links a free-text body asks for (`{cancelUrl}`, `{{reschedule_url}}` …). */
export function linksInText(text?: string | null): Set<LinkVariable> {
  const out = new Set<LinkVariable>();
  if (!text) return out;
  for (const m of text.matchAll(TEXT_PLACEHOLDER)) {
    const link = TEXT_LINK_NAMES[m[1] ?? m[2]];
    if (link) out.add(link);
  }
  return out;
}

/** Links an approved WhatsApp template's bound placeholders ask for. */
export function linksInWhatsappTemplate(
  template:
    | {
        components?: unknown;
        variable_mapping?: Record<string, string> | null;
      }
    | null
    | undefined,
): Set<LinkVariable> {
  const out = new Set<LinkVariable>();
  if (!template) return out;
  const mapping = template.variable_mapping ?? {};
  const declared = [
    ...orderedBodyParameters(template.components),
    ...urlButtonParameters(template.components).map((p) => p.key),
  ];
  for (const name of declared) {
    const link = SOURCE_TO_LINK[mapping[name] as string];
    if (link) out.add(link);
  }
  return out;
}

/** Human wording for an error message, e.g. "cancel link, reschedule link". */
export function describeLinks(links: Iterable<LinkVariable>): string {
  const words: Record<LinkVariable, string> = {
    [LINK_VARIABLE.CANCEL]: 'cancel link',
    [LINK_VARIABLE.RESCHEDULE]: 'reschedule link',
    [LINK_VARIABLE.REVIEW]: 'review link',
  };
  return [...links].map((l) => words[l]).join(', ');
}

/**
 * Refuses a rule whose message needs a link its trigger can never supply
 * (e.g. a cancel link in an "appointment cancelled" message). Checked when the
 * rule or its template is saved, so the clinic hears about it then — the send
 * would otherwise be blocked later, quietly, as LINK_UNAVAILABLE.
 */
export function assertTriggerCanCarryLinks(
  trigger: string | null | undefined,
  links: ReadonlySet<LinkVariable>,
): void {
  if (links.size === 0 || !trigger) return;
  const unsupported = [...links].filter(
    (l) => !triggerSupportsLink(trigger, l),
  );
  if (unsupported.length === 0) return;
  const review = unsupported.includes(LINK_VARIABLE.REVIEW);
  const supported = review ? REVIEW_LINK_TRIGGERS : LINK_CAPABLE_TRIGGERS;
  throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
    message:
      `This message uses a ${describeLinks(unsupported)}, which "${trigger}" messages cannot carry. ` +
      (review
        ? `Review links are only available for: ${REVIEW_LINK_TRIGGERS.join(', ')}.`
        : `Cancel / reschedule links are only available for: ${LINK_CAPABLE_TRIGGERS.join(', ')}.`),
    publicContext: {
      reason: 'LINK_NOT_SUPPORTED_FOR_TRIGGER',
      trigger,
      links: unsupported,
      supportedTriggers: [...supported],
    },
  });
}
