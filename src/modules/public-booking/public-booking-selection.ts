import {
  SESSION_UNSET,
  type SessionPatch,
} from '../ai-orchestrator/conversation-session.service';

/**
 * What a public-booking selection writes to the conversation session, in one
 * place, for BOTH booking paths: the AI `select_*` tools
 * (`AiToolDispatchService`) and the deterministic flow
 * (`PublicBookingFlowService`). FR-P003 requires that neither path can book
 * something the other would refuse; the cascade below is part of that — a
 * selection must invalidate every choice that depended on it.
 *
 * Every reset uses `SESSION_UNSET`, never `undefined`: `ConversationSessionService`
 * drops `undefined` to PRESERVE the stored value, so an `undefined` "reset" is a
 * silent no-op (the AI-006 / F-21 bug).
 */
export type SelectionPatch = Pick<
  SessionPatch,
  | 'selectedClinicId'
  | 'selectedBranchId'
  | 'selectedDoctorId'
  | 'selectedDoctorMode'
  | 'selectedServiceIds'
  | 'selectedStartAt'
  | 'selectedCategoryId'
>;

/** A new clinic invalidates every downstream choice; a single-branch clinic needs no branch pick. */
export function clinicSelectedPatch(
  clinicId: string,
  onlyBranchId?: string,
): SelectionPatch {
  return {
    selectedClinicId: clinicId,
    selectedBranchId: onlyBranchId,
    selectedDoctorId: SESSION_UNSET,
    selectedDoctorMode: SESSION_UNSET,
    selectedServiceIds: SESSION_UNSET,
    selectedCategoryId: SESSION_UNSET,
    selectedStartAt: SESSION_UNSET,
  };
}

/** Doctors and services are branch-specific, so a branch change invalidates them and the time. */
export function branchSelectedPatch(
  clinicId: string,
  branchId: string,
): SelectionPatch {
  return {
    selectedClinicId: clinicId,
    selectedBranchId: branchId,
    selectedDoctorId: SESSION_UNSET,
    selectedDoctorMode: SESSION_UNSET,
    selectedServiceIds: SESSION_UNSET,
    selectedCategoryId: SESSION_UNSET,
    selectedStartAt: SESSION_UNSET,
  };
}

/**
 * Records the service set, and the main category it was chosen under: the one the
 * caller validated it against, or none (cleared) — so a category recorded for
 * earlier services never constrains services chosen without one.
 */
export function servicesSelectedPatch(
  serviceIds: string[],
  /** `false` when the chosen doctor cannot perform the new services. */
  keepDoctor = true,
  categoryId?: string,
): SelectionPatch {
  return {
    selectedServiceIds: serviceIds,
    selectedCategoryId: categoryId ?? SESSION_UNSET,
    ...(keepDoctor
      ? {}
      : {
          selectedDoctorId: SESSION_UNSET,
          selectedDoctorMode: SESSION_UNSET,
          selectedStartAt: SESSION_UNSET,
        }),
  };
}

/**
 * Spec 022 (T040) — new services while "any available doctor" is chosen: the mode stays, but the
 * doctor assigned to the old time (and the time itself) no longer fit the new duration.
 */
export function servicesSelectedAnyDoctorPatch(
  serviceIds: string[],
  categoryId?: string,
): SelectionPatch {
  return {
    selectedServiceIds: serviceIds,
    selectedCategoryId: categoryId ?? SESSION_UNSET,
    selectedDoctorId: SESSION_UNSET,
    selectedStartAt: SESSION_UNSET,
  };
}

/**
 * A different doctor has a different calendar, so a previously chosen time is stale. A doctor
 * may also be chosen BEFORE a service (a doctor's own "Book" button): choosing one that does not
 * perform the already-selected services clears them (`keepServices = false`) — the mirror of
 * {@link servicesSelectedPatch} clearing a doctor who cannot perform new services. Either way the
 * session never holds a doctor/service pair the clinic did not configure.
 */
export function doctorSelectedPatch(
  staffId: string,
  keepServices = true,
): SelectionPatch {
  return {
    selectedDoctorId: staffId,
    selectedDoctorMode: SESSION_UNSET,
    selectedStartAt: SESSION_UNSET,
    ...(keepServices
      ? {}
      : {
          selectedServiceIds: SESSION_UNSET,
          selectedCategoryId: SESSION_UNSET,
        }),
  };
}

/** Spec 022 (T040) — "any available doctor": no doctor until a time is picked. */
export function anyDoctorSelectedPatch(): SelectionPatch {
  return {
    selectedDoctorId: SESSION_UNSET,
    selectedDoctorMode: 'ANY',
    selectedStartAt: SESSION_UNSET,
  };
}

export function slotSelectedPatch(startAt: string): SelectionPatch {
  return { selectedStartAt: startAt };
}

/** Spec 022 (T040) — a time under "any available doctor" records the doctor the server assigned. */
export function anyDoctorSlotSelectedPatch(
  startAt: string,
  staffId: string,
): SelectionPatch {
  return { selectedStartAt: startAt, selectedDoctorId: staffId };
}
