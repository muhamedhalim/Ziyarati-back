import type { AvailabilityService } from '../scheduling/availability.service';
import type { PublicDiscoveryService } from '../public-discovery/public-discovery.service';

/**
 * The booking-draft RULES every patient-facing channel shares (owner decision
 * D8, audit 6.2): the website step-by-step flow (`PublicBookingFlowService`),
 * the website assistant (`AiToolPublicBookingHandler`) and the WhatsApp
 * assistant (`WhatsappBookingToolHandler`). Same rules, validation,
 * availability and pricing everywhere, different UX.
 *
 * What stays per channel, on purpose: the order of steps and what a new choice
 * clears (`public-booking-selection.ts` for the website, where a doctor may be
 * picked before a service; `ai/tools/whatsapp-booking/whatsapp-booking.state.ts`
 * for WhatsApp, a fixed ten-step order with one service), and how a refusal is
 * phrased.
 *
 * What is the same, and lives here:
 *   - whether a doctor may be chosen at a branch, and whether that doctor
 *     performs the services already chosen ({@link checkDoctorChoice});
 *   - whether a time may be recorded ({@link verifyDraftSlot}): the services
 *     must still be offered at the branch and performed by the doctor, and
 *     the shared availability engine must offer the time for the services'
 *     whole duration.
 *
 * `AppointmentsService.create` re-checks all of it inside the booking
 * transaction; these checks exist so a patient is never walked to the end of
 * the flow with a choice the booking will refuse.
 *
 * Plain functions over the services each caller already holds (structural
 * `Pick`s), so no channel gains a dependency.
 */
export interface BookingDraftFacts {
  discovery: Pick<
    PublicDiscoveryService,
    'listBranchDoctors' | 'serviceSelection'
  >;
  availability: Pick<AvailabilityService, 'verifySlot'>;
}

export interface DoctorChoice {
  /** The doctor is on the branch's public roster. */
  atBranch: boolean;
  /**
   * The doctor is configured for EVERY service already chosen (`true` when
   * none is chosen yet). When `false`, the caller decides the UX: the website
   * clears the services, WhatsApp refuses the doctor.
   */
  performsServices: boolean;
}

export async function checkDoctorChoice(
  facts: Pick<BookingDraftFacts, 'discovery'>,
  tenantId: string,
  branchId: string,
  staffId: string,
  serviceIds: readonly string[],
): Promise<DoctorChoice> {
  const atBranch = (
    await facts.discovery.listBranchDoctors(tenantId, branchId)
  ).some((d) => d.id === staffId);
  if (!atBranch) return { atBranch: false, performsServices: false };
  const performsServices =
    serviceIds.length === 0 ||
    (
      await facts.discovery.listBranchDoctors(tenantId, branchId, {
        serviceIds: [...serviceIds],
        configuredOnly: true,
      })
    ).some((d) => d.id === staffId);
  return { atBranch, performsServices };
}

export const DRAFT_SLOT_REFUSAL = {
  /** The services are no longer offered here, or not by this doctor. */
  SERVICE_NOT_BOOKABLE: 'SERVICE_NOT_BOOKABLE',
  /** The availability engine does not offer the time (taken, closed, past). */
  SLOT_UNAVAILABLE: 'SLOT_UNAVAILABLE',
} as const;
export type DraftSlotRefusal =
  (typeof DRAFT_SLOT_REFUSAL)[keyof typeof DRAFT_SLOT_REFUSAL];

export type DraftSlotCheck =
  | { bookable: true; minutes: number; reasons: string[] }
  | {
      bookable: false;
      refusal: DraftSlotRefusal;
      minutes: number;
      reasons: string[];
    };

/** May the draft record `start` with this doctor for these services? */
export async function verifyDraftSlot(
  facts: BookingDraftFacts,
  tenantId: string,
  draft: {
    branchId: string;
    staffId: string;
    serviceIds: readonly string[];
    start: Date;
  },
): Promise<DraftSlotCheck> {
  const selection = await facts.discovery.serviceSelection(
    tenantId,
    draft.branchId,
    draft.serviceIds,
    { staffId: draft.staffId },
  );
  if (
    !(selection.minutes > 0) ||
    selection.notOfferedAtBranch.length > 0 ||
    selection.notOfferedByDoctor.length > 0
  ) {
    return {
      bookable: false,
      refusal: DRAFT_SLOT_REFUSAL.SERVICE_NOT_BOOKABLE,
      minutes: selection.minutes,
      reasons: ['the service cannot be booked with this doctor here'],
    };
  }
  const check = await facts.availability.verifySlot(tenantId, {
    branchId: draft.branchId,
    staffId: draft.staffId,
    start: draft.start,
    minutes: selection.minutes,
  });
  return check.bookable
    ? { bookable: true, minutes: selection.minutes, reasons: [] }
    : {
        bookable: false,
        refusal: DRAFT_SLOT_REFUSAL.SLOT_UNAVAILABLE,
        minutes: selection.minutes,
        reasons: check.reasons,
      };
}
