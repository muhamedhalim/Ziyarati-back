import type { AiSession } from '../../../ai-orchestrator/ai-channel.constants';
import {
  SESSION_UNSET,
  type SessionPatch,
} from '../../../ai-orchestrator/conversation-session.service';
import { readPatientIdentity } from '../../../public-booking/booking-patient-identity';

/**
 * The WhatsApp booking state machine — pure, no I/O.
 *
 * WHY IT EXISTS. The WhatsApp assistant used to book through
 * `book_appointment`, which takes branch, doctor, service and time as model
 * arguments. Which steps ran, in what order, and whether a doctor actually
 * belonged to the chosen service was the model's call: it could skip the
 * category, offer every service at once, list a doctor from another branch, or
 * book straight after a time was mentioned. The website ("Ziyara") assistant
 * never had that problem, because every choice there is a validated `select_*`
 * call recorded on the server-side session, and the booking tool takes no ids.
 *
 * This module is the same idea for WhatsApp, made explicit: the step order is
 * data, each step is complete or not according to the session alone, and a
 * step can only be entered once every earlier step is complete. The tool
 * handler (`WhatsappBookingToolHandler`) enforces it on every call; the model
 * only proposes.
 *
 * The clinic is step 1 and is never chosen on this channel: a WhatsApp number
 * belongs to exactly one clinic, so it is locked to the conversation's tenant.
 */
export const BOOKING_STEP = {
  CLINIC: 'CLINIC',
  LOCATION: 'LOCATION',
  BRANCH: 'BRANCH',
  CATEGORY: 'CATEGORY',
  SERVICE: 'SERVICE',
  DOCTOR: 'DOCTOR',
  SLOT: 'SLOT',
  INSURANCE: 'INSURANCE',
  IDENTITY: 'IDENTITY',
  REVIEW: 'REVIEW',
  CONFIRM: 'CONFIRM',
} as const;

export type BookingStep = (typeof BOOKING_STEP)[keyof typeof BOOKING_STEP];

/** The mandatory order. Index + 1 is the step number shown to the model. */
export const BOOKING_STEP_ORDER: readonly BookingStep[] = [
  BOOKING_STEP.CLINIC,
  BOOKING_STEP.LOCATION,
  BOOKING_STEP.BRANCH,
  BOOKING_STEP.CATEGORY,
  BOOKING_STEP.SERVICE,
  BOOKING_STEP.DOCTOR,
  BOOKING_STEP.SLOT,
  BOOKING_STEP.INSURANCE,
  BOOKING_STEP.IDENTITY,
  BOOKING_STEP.REVIEW,
  BOOKING_STEP.CONFIRM,
];

export const BOOKING_STEP_COUNT = BOOKING_STEP_ORDER.length;

/**
 * The category id under which services the clinic never categorised are
 * offered. Not a UUID on purpose: it can never collide with a real category,
 * and the booking write is then made without a `mainCategoryId`.
 */
export const UNCATEGORIZED_CATEGORY_ID = 'uncategorized';

export function isBookingStep(value: unknown): value is BookingStep {
  return (
    typeof value === 'string' &&
    (BOOKING_STEP_ORDER as readonly string[]).includes(value)
  );
}

export function stepNumber(step: BookingStep): number {
  return BOOKING_STEP_ORDER.indexOf(step) + 1;
}

/** What the session says has been chosen. Read-only view of `AiSession`. */
export interface BookingDraft {
  clinicId?: string;
  cityId?: string;
  branchId?: string;
  categoryId?: string;
  serviceId?: string;
  staffId?: string;
  startAt?: string;
  hasInsurance?: boolean;
  /**
   * When the patient's ID number was captured in this chat (a version, never the
   * number): a different number after the review needs a new review.
   */
  identityAt?: string;
}

/** Facts the session alone cannot answer; the handler reads them from the database. */
export interface BookingFacts {
  /** The clinic's active branches span more than one city. */
  locationRequired: boolean;
  /** The patient's own record already holds an ID document: it is not asked for. */
  identityOnFile: boolean;
  /** A review of exactly this draft is waiting for the patient's answer. */
  reviewed: boolean;
}

export function draftFromSession(session: AiSession): BookingDraft {
  const services = session.selectedServiceIds ?? [];
  return {
    clinicId: session.selectedClinicId || undefined,
    cityId: session.selectedCityId || undefined,
    branchId: session.selectedBranchId || undefined,
    categoryId: session.selectedCategoryId || undefined,
    // One service per WhatsApp booking: the category step narrows to one.
    serviceId: services.length === 1 ? services[0] : undefined,
    staffId:
      session.selectedDoctorMode === 'ANY'
        ? undefined
        : session.selectedDoctorId || undefined,
    startAt: session.selectedStartAt || undefined,
    hasInsurance:
      typeof session.bookingHasInsurance === 'boolean'
        ? session.bookingHasInsurance
        : undefined,
    identityAt: readPatientIdentity(session)
      ? session.patientIdentity?.at
      : undefined,
  };
}

export function isStepComplete(
  step: BookingStep,
  draft: BookingDraft,
  facts: BookingFacts,
): boolean {
  switch (step) {
    case BOOKING_STEP.CLINIC:
      return !!draft.clinicId;
    case BOOKING_STEP.LOCATION:
      return !facts.locationRequired || !!draft.cityId;
    case BOOKING_STEP.BRANCH:
      return !!draft.branchId;
    case BOOKING_STEP.CATEGORY:
      return !!draft.categoryId;
    case BOOKING_STEP.SERVICE:
      return !!draft.serviceId;
    case BOOKING_STEP.DOCTOR:
      return !!draft.staffId;
    case BOOKING_STEP.SLOT:
      return !!draft.startAt;
    case BOOKING_STEP.INSURANCE:
      return typeof draft.hasInsurance === 'boolean';
    case BOOKING_STEP.IDENTITY:
      return facts.identityOnFile || !!draft.identityAt;
    case BOOKING_STEP.REVIEW:
      return facts.reviewed;
    case BOOKING_STEP.CONFIRM:
      return false;
  }
}

/** The first step that is not complete — where the conversation is. */
export function currentStep(
  draft: BookingDraft,
  facts: BookingFacts,
): BookingStep {
  return (
    BOOKING_STEP_ORDER.find((s) => !isStepComplete(s, draft, facts)) ??
    BOOKING_STEP.CONFIRM
  );
}

/**
 * The earliest incomplete step BEFORE `step`, or `null` when `step` may run.
 *
 * Going back is always allowed (re-choosing a branch, a category, a time): the
 * new choice clears everything after it. Going forward past an incomplete step
 * is what this refuses — the model cannot pick a doctor before a service, or a
 * time before a doctor, whatever the patient said.
 */
export function missingPrerequisite(
  step: BookingStep,
  draft: BookingDraft,
  facts: BookingFacts,
): BookingStep | null {
  for (const earlier of BOOKING_STEP_ORDER) {
    if (earlier === step) return null;
    if (!isStepComplete(earlier, draft, facts)) return earlier;
  }
  return null;
}

/**
 * Every SELECTION recorded after `step`, cleared. A choice invalidates every
 * choice that depended on it: a new branch has its own categories, services and
 * doctors; a new service its own doctors; a new doctor its own calendar.
 *
 * The insurance answer is not here on purpose: it is a fact about the patient,
 * not a selection, and asking it again after the patient changed the time would
 * be asking for information they already gave. It is cleared only when the whole
 * booking starts over ({@link startOverPatch}). The ID number survives even
 * that: it is dropped once the booking is made.
 *
 * Clearing is only the first half of a change: the handler then puts back every
 * cleared choice that is still valid (`keepValidChoices`), so the patient is
 * asked again only about what the change really invalidated.
 */
function clearedAfter(step: BookingStep): SessionPatch {
  const patch: SessionPatch = {};
  const after = BOOKING_STEP_ORDER.slice(BOOKING_STEP_ORDER.indexOf(step) + 1);
  for (const later of after) {
    switch (later) {
      case BOOKING_STEP.BRANCH:
        patch.selectedBranchId = SESSION_UNSET;
        break;
      case BOOKING_STEP.CATEGORY:
        patch.selectedCategoryId = SESSION_UNSET;
        break;
      case BOOKING_STEP.SERVICE:
        patch.selectedServiceIds = SESSION_UNSET;
        break;
      case BOOKING_STEP.DOCTOR:
        patch.selectedDoctorId = SESSION_UNSET;
        patch.selectedDoctorMode = SESSION_UNSET;
        break;
      case BOOKING_STEP.SLOT:
        patch.selectedStartAt = SESSION_UNSET;
        break;
      default:
        break;
    }
  }
  return patch;
}

/**
 * `step`'s own choice and every later one, cleared — what happens when a choice
 * the session holds is found to be no longer valid (a branch deactivated, a
 * doctor removed from the service, a time taken by someone else): the
 * conversation goes back to exactly that step, and nothing that depended on the
 * stale choice survives.
 */
export function clearFromPatch(step: BookingStep): SessionPatch {
  const index = BOOKING_STEP_ORDER.indexOf(step);
  if (index <= 0) return clearedAfter(BOOKING_STEP.CLINIC);
  const patch = clearedAfter(BOOKING_STEP_ORDER[index - 1]);
  if (step === BOOKING_STEP.LOCATION) patch.selectedCityId = SESSION_UNSET;
  if (step === BOOKING_STEP.INSURANCE) patch.bookingHasInsurance = SESSION_UNSET;
  return patch;
}

/**
 * The session with `patch` applied in memory, exactly as `ConversationSessionService.patch`
 * merges it (a shallow merge; `undefined` is skipped, `SESSION_UNSET` is stored
 * and reads as "not chosen"). Lets the handler reason about the state it is
 * about to write without reading it back.
 */
export function applySessionPatch(
  session: AiSession,
  patch: SessionPatch,
): AiSession {
  const next: Record<string, unknown> = { ...session };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) next[key] = value;
  }
  return next as AiSession;
}

/** Records one step's choice and clears every later choice (see {@link clearedAfter}). */
export function selectionPatch(
  step:
    | typeof BOOKING_STEP.LOCATION
    | typeof BOOKING_STEP.BRANCH
    | typeof BOOKING_STEP.CATEGORY
    | typeof BOOKING_STEP.SERVICE
    | typeof BOOKING_STEP.DOCTOR
    | typeof BOOKING_STEP.SLOT,
  value: string,
): SessionPatch {
  const cleared = clearedAfter(step);
  switch (step) {
    case BOOKING_STEP.LOCATION:
      return { ...cleared, selectedCityId: value };
    case BOOKING_STEP.BRANCH:
      return { ...cleared, selectedBranchId: value };
    case BOOKING_STEP.CATEGORY:
      return { ...cleared, selectedCategoryId: value };
    case BOOKING_STEP.SERVICE:
      return { ...cleared, selectedServiceIds: [value] };
    case BOOKING_STEP.DOCTOR:
      return { ...cleared, selectedDoctorId: value, selectedDoctorMode: SESSION_UNSET };
    case BOOKING_STEP.SLOT:
      return { ...cleared, selectedStartAt: value };
  }
}

/**
 * A fresh booking in `clinicId` (the WhatsApp number's own clinic): every
 * selection and the insurance answer cleared, the clinic locked. Also how a
 * conversation whose session names a DIFFERENT clinic is brought back — nothing
 * from that other clinic's context (branch, service, doctor, time) survives.
 */
export function startOverPatch(
  clinicId: string,
  onlyBranchId?: string,
): SessionPatch {
  return {
    selectedClinicId: clinicId,
    selectedCityId: SESSION_UNSET,
    selectedBranchId: onlyBranchId ?? SESSION_UNSET,
    selectedCategoryId: SESSION_UNSET,
    selectedServiceIds: SESSION_UNSET,
    selectedDoctorId: SESSION_UNSET,
    selectedDoctorMode: SESSION_UNSET,
    selectedStartAt: SESSION_UNSET,
    bookingHasInsurance: SESSION_UNSET,
    wantedServiceId: SESSION_UNSET,
  };
}

/**
 * The confirmation key for exactly this draft. A review issues it; the confirm
 * call checks it. Any change after the review — another time, doctor, service,
 * branch or insurance answer — produces a different key, so the patient can
 * only ever confirm the booking they were actually shown.
 */
export function reviewKey(draft: BookingDraft): string {
  return [
    'wa_book',
    draft.branchId ?? '-',
    draft.categoryId ?? '-',
    draft.serviceId ?? '-',
    draft.staffId ?? '-',
    draft.startAt ?? '-',
    draft.hasInsurance === undefined ? '-' : String(draft.hasInsurance),
    ...(draft.identityAt ? [draft.identityAt] : []),
  ].join(':');
}

/** Is there a live (unexpired) review of exactly this draft in the session? */
export function hasLiveReview(
  session: AiSession,
  draft: BookingDraft,
  now: number = Date.now(),
): boolean {
  const pending = session.pendingConfirmations?.[reviewKey(draft)];
  return !!pending && new Date(pending.expiresAt).getTime() > now;
}
