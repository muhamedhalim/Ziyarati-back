import { SESSION_UNSET } from '../../../ai-orchestrator/conversation-session.service';
import {
  BOOKING_STEP,
  BOOKING_STEP_ORDER,
  UNCATEGORIZED_CATEGORY_ID,
  applySessionPatch,
  clearFromPatch,
  currentStep,
  draftFromSession,
  hasLiveReview,
  missingPrerequisite,
  reviewKey,
  selectionPatch,
  startOverPatch,
  type BookingDraft,
} from './whatsapp-booking.state';

/**
 * The pure WhatsApp booking state machine: the step order is data, each step is
 * complete or not from the session alone, a later step is refused until every
 * earlier one is complete, and a choice clears every choice after it.
 */

const FULL: BookingDraft = {
  clinicId: 'clinic-a',
  branchId: 'branch-1',
  categoryId: 'cat-1',
  serviceId: 'svc-1',
  staffId: 'doc-1',
  startAt: '2026-12-20T09:00:00.000Z',
  hasInsurance: false,
};
const NO_LOCATION = {
  locationRequired: false,
  identityOnFile: true,
  reviewed: false,
};

describe('step order', () => {
  it('is exactly the eleven mandatory steps, in order', () => {
    expect(BOOKING_STEP_ORDER).toEqual([
      'CLINIC',
      'LOCATION',
      'BRANCH',
      'CATEGORY',
      'SERVICE',
      'DOCTOR',
      'SLOT',
      'INSURANCE',
      'IDENTITY',
      'REVIEW',
      'CONFIRM',
    ]);
  });

  it('walks forward one step at a time as each choice is recorded', () => {
    const draft: BookingDraft = {};
    expect(currentStep(draft, NO_LOCATION)).toBe(BOOKING_STEP.CLINIC);
    const expected = [
      ['clinicId', 'BRANCH'], // LOCATION is skipped only because it is not required
      ['branchId', 'CATEGORY'],
      ['categoryId', 'SERVICE'],
      ['serviceId', 'DOCTOR'],
      ['staffId', 'SLOT'],
      ['startAt', 'INSURANCE'],
      ['hasInsurance', 'REVIEW'],
    ] as const;
    for (const [key, next] of expected) {
      (draft as Record<string, unknown>)[key] = FULL[key];
      expect(currentStep(draft, NO_LOCATION)).toBe(next);
    }
    expect(currentStep(draft, { ...NO_LOCATION, reviewed: true })).toBe(
      BOOKING_STEP.CONFIRM,
    );
  });

  it('asks for the ID number after insurance, unless the patient gave it or it is on their record', () => {
    const missing = { ...NO_LOCATION, identityOnFile: false };
    expect(currentStep(FULL, missing)).toBe(BOOKING_STEP.IDENTITY);
    expect(missingPrerequisite(BOOKING_STEP.REVIEW, FULL, missing)).toBe(
      BOOKING_STEP.IDENTITY,
    );
    const given = { ...FULL, identityAt: '2026-12-17T09:00:00.000Z' };
    expect(currentStep(given, missing)).toBe(BOOKING_STEP.REVIEW);
    // A different number after the review needs a new review.
    expect(reviewKey(given)).not.toBe(
      reviewKey({ ...given, identityAt: '2026-12-17T09:05:00.000Z' }),
    );
  });

  it('asks for the city only when the clinic spans several cities', () => {
    const draft = { clinicId: 'clinic-a' };
    expect(currentStep(draft, NO_LOCATION)).toBe(BOOKING_STEP.BRANCH);
    expect(currentStep(draft, { ...NO_LOCATION, locationRequired: true })).toBe(
      BOOKING_STEP.LOCATION,
    );
    expect(
      currentStep({ ...draft, cityId: 'city-1' }, { ...NO_LOCATION, locationRequired: true }),
    ).toBe(BOOKING_STEP.BRANCH);
  });
});

describe('missingPrerequisite — no step may be skipped', () => {
  it.each([
    ['DOCTOR before a service', BOOKING_STEP.DOCTOR, { clinicId: 'c', branchId: 'b', categoryId: 'k' }, 'SERVICE'],
    ['SERVICE before a category', BOOKING_STEP.SERVICE, { clinicId: 'c', branchId: 'b' }, 'CATEGORY'],
    ['SLOT before a doctor', BOOKING_STEP.SLOT, { clinicId: 'c', branchId: 'b', categoryId: 'k', serviceId: 's' }, 'DOCTOR'],
    ['INSURANCE before a time', BOOKING_STEP.INSURANCE, { ...FULL, startAt: undefined, hasInsurance: undefined }, 'SLOT'],
    ['CATEGORY before a branch', BOOKING_STEP.CATEGORY, { clinicId: 'c' }, 'BRANCH'],
  ])('refuses %s', (_label, step, draft, missing) => {
    expect(missingPrerequisite(step, draft as BookingDraft, NO_LOCATION)).toBe(missing);
  });

  it('CONFIRM needs a live review of exactly this draft', () => {
    expect(missingPrerequisite(BOOKING_STEP.CONFIRM, FULL, NO_LOCATION)).toBe(
      BOOKING_STEP.REVIEW,
    );
    expect(
      missingPrerequisite(BOOKING_STEP.CONFIRM, FULL, { ...NO_LOCATION, reviewed: true }),
    ).toBeNull();
  });

  it('going BACK to an earlier step is always allowed', () => {
    expect(missingPrerequisite(BOOKING_STEP.BRANCH, FULL, NO_LOCATION)).toBeNull();
    expect(missingPrerequisite(BOOKING_STEP.CATEGORY, FULL, NO_LOCATION)).toBeNull();
  });
});

describe('cascade — a choice clears every later choice', () => {
  it('a new branch clears category, service, doctor and time', () => {
    expect(selectionPatch(BOOKING_STEP.BRANCH, 'branch-2')).toEqual({
      selectedBranchId: 'branch-2',
      selectedCategoryId: SESSION_UNSET,
      selectedServiceIds: SESSION_UNSET,
      selectedDoctorId: SESSION_UNSET,
      selectedDoctorMode: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
  });

  it('a new category clears the service and everything after; never the branch', () => {
    const patch = selectionPatch(BOOKING_STEP.CATEGORY, 'cat-2');
    expect(patch.selectedCategoryId).toBe('cat-2');
    expect(patch.selectedServiceIds).toBe(SESSION_UNSET);
    expect(patch.selectedDoctorId).toBe(SESSION_UNSET);
    expect(patch.selectedStartAt).toBe(SESSION_UNSET);
    expect('selectedBranchId' in patch).toBe(false);
  });

  it('a new time clears nothing else, and the insurance answer is never cleared by a selection', () => {
    expect(selectionPatch(BOOKING_STEP.SLOT, FULL.startAt!)).toEqual({
      selectedStartAt: FULL.startAt,
    });
    for (const step of [
      BOOKING_STEP.LOCATION,
      BOOKING_STEP.BRANCH,
      BOOKING_STEP.CATEGORY,
      BOOKING_STEP.SERVICE,
      BOOKING_STEP.DOCTOR,
    ] as const) {
      expect('bookingHasInsurance' in selectionPatch(step, 'x')).toBe(false);
    }
  });

  it('clearFromPatch(step) clears that step and every later one', () => {
    expect(clearFromPatch(BOOKING_STEP.DOCTOR)).toEqual({
      selectedDoctorId: SESSION_UNSET,
      selectedDoctorMode: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
    expect(clearFromPatch(BOOKING_STEP.SLOT)).toEqual({
      selectedStartAt: SESSION_UNSET,
    });
  });

  it('startOverPatch locks the clinic and clears every selection and the insurance answer', () => {
    const session = applySessionPatch(
      {
        selectedClinicId: 'clinic-b',
        selectedBranchId: 'branch-of-b',
        selectedCategoryId: 'cat',
        selectedServiceIds: ['svc'],
        selectedDoctorId: 'doc',
        selectedStartAt: FULL.startAt,
        bookingHasInsurance: true,
      },
      startOverPatch('clinic-a'),
    );
    expect(draftFromSession(session)).toEqual({ clinicId: 'clinic-a' });
  });
});

describe('draftFromSession', () => {
  it('reads one service only — several selected services are not a WhatsApp draft', () => {
    expect(draftFromSession({ selectedServiceIds: ['a', 'b'] }).serviceId).toBeUndefined();
    expect(draftFromSession({ selectedServiceIds: ['a'] }).serviceId).toBe('a');
  });

  it('treats a cleared (null) key as not chosen', () => {
    expect(
      draftFromSession({
        selectedBranchId: null as never,
        bookingHasInsurance: null as never,
      }),
    ).toEqual({});
  });

  it('the uncategorised group is a valid category choice', () => {
    expect(
      draftFromSession({ selectedCategoryId: UNCATEGORIZED_CATEGORY_ID }).categoryId,
    ).toBe(UNCATEGORIZED_CATEGORY_ID);
  });
});

describe('review key — only the booking that was shown can be confirmed', () => {
  it('changes when any reviewed choice changes', () => {
    const base = reviewKey(FULL);
    for (const change of [
      { branchId: 'branch-2' },
      { serviceId: 'svc-2' },
      { staffId: 'doc-2' },
      { startAt: '2026-12-20T10:00:00.000Z' },
      { hasInsurance: true },
    ]) {
      expect(reviewKey({ ...FULL, ...change })).not.toBe(base);
    }
  });

  it('hasLiveReview honours expiry', () => {
    const key = reviewKey(FULL);
    const session = {
      ...applySessionPatch({}, {
        selectedClinicId: FULL.clinicId,
        selectedBranchId: FULL.branchId,
        selectedCategoryId: FULL.categoryId,
        selectedServiceIds: [FULL.serviceId!],
        selectedDoctorId: FULL.staffId,
        selectedStartAt: FULL.startAt,
        bookingHasInsurance: FULL.hasInsurance,
      }),
      pendingConfirmations: {
        [key]: { token: 't', expiresAt: '2026-12-12T10:00:00.000Z', turnId: 'turn-1' },
      },
    };
    const draft = draftFromSession(session);
    expect(hasLiveReview(session, draft, Date.parse('2026-12-12T09:59:00Z'))).toBe(true);
    expect(hasLiveReview(session, draft, Date.parse('2026-12-12T10:01:00Z'))).toBe(false);
  });
});
