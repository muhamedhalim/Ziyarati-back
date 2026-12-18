import { SESSION_UNSET } from '../ai-orchestrator/conversation-session.service';
import {
  anyDoctorSelectedPatch,
  anyDoctorSlotSelectedPatch,
  branchSelectedPatch,
  clinicSelectedPatch,
  doctorSelectedPatch,
  servicesSelectedAnyDoctorPatch,
  servicesSelectedPatch,
  slotSelectedPatch,
} from './public-booking-selection';

describe('public booking selection patches', () => {
  it('a new clinic clears branch-dependent choices with the real clear sentinel, not undefined', () => {
    const p = clinicSelectedPatch('c1');
    expect(p).toEqual({
      selectedClinicId: 'c1',
      selectedBranchId: undefined,
      selectedDoctorId: SESSION_UNSET,
      selectedDoctorMode: SESSION_UNSET,
      selectedServiceIds: SESSION_UNSET,
      selectedCategoryId: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
    // `undefined` would be dropped by the session service and preserve stale state.
    expect(p.selectedDoctorId).not.toBeUndefined();
    expect(p.selectedServiceIds).not.toBeUndefined();
    expect(p.selectedStartAt).not.toBeUndefined();
  });

  it('a single-branch clinic auto-selects its branch', () => {
    expect(clinicSelectedPatch('c1', 'b1').selectedBranchId).toBe('b1');
  });

  it('a branch change clears doctor, services and time', () => {
    expect(branchSelectedPatch('c1', 'b2')).toEqual({
      selectedClinicId: 'c1',
      selectedBranchId: 'b2',
      selectedDoctorId: SESSION_UNSET,
      selectedDoctorMode: SESSION_UNSET,
      selectedServiceIds: SESSION_UNSET,
      selectedCategoryId: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
  });

  it('a doctor change clears the time; a slot or service pick clears nothing', () => {
    expect(doctorSelectedPatch('d1')).toEqual({
      selectedDoctorId: 'd1',
      selectedDoctorMode: SESSION_UNSET,
      selectedStartAt: SESSION_UNSET,
    });
    expect(slotSelectedPatch('2026-10-26T09:00:00Z')).toEqual({
      selectedStartAt: '2026-10-26T09:00:00Z',
    });
    expect(servicesSelectedPatch(['s1'])).toEqual({
      selectedServiceIds: ['s1'],
      selectedCategoryId: SESSION_UNSET,
    });
  });

  describe('the main category the services were chosen under', () => {
    it('is recorded with the services, and cleared when they come without one', () => {
      expect(servicesSelectedPatch(['s1'], true, 'cat-1')).toEqual({
        selectedServiceIds: ['s1'],
        selectedCategoryId: 'cat-1',
      });
      // Never left behind to constrain services chosen elsewhere (the assistant).
      expect(servicesSelectedPatch(['s1']).selectedCategoryId).toBe(
        SESSION_UNSET,
      );
      expect(
        servicesSelectedAnyDoctorPatch(['s1'], 'uncategorized')
          .selectedCategoryId,
      ).toBe('uncategorized');
    });

    it('goes with the services: cleared by a clinic, a branch, or a doctor who drops them', () => {
      expect(clinicSelectedPatch('c1').selectedCategoryId).toBe(SESSION_UNSET);
      expect(branchSelectedPatch('c1', 'b1').selectedCategoryId).toBe(
        SESSION_UNSET,
      );
      expect(doctorSelectedPatch('d1', false).selectedCategoryId).toBe(
        SESSION_UNSET,
      );
      expect(doctorSelectedPatch('d1')).not.toHaveProperty(
        'selectedCategoryId',
      );
    });
  });

  describe('any available doctor (spec 022, T040)', () => {
    it('choosing it clears a specific doctor and the time, and records the mode', () => {
      expect(anyDoctorSelectedPatch()).toEqual({
        selectedDoctorId: SESSION_UNSET,
        selectedDoctorMode: 'ANY',
        selectedStartAt: SESSION_UNSET,
      });
    });

    it('a time records the doctor the server assigned and keeps the mode', () => {
      expect(anyDoctorSlotSelectedPatch('2026-10-26T09:00:00Z', 'd2')).toEqual({
        selectedStartAt: '2026-10-26T09:00:00Z',
        selectedDoctorId: 'd2',
      });
    });

    it('new services keep the mode but drop the assigned doctor and time', () => {
      expect(servicesSelectedAnyDoctorPatch(['s2'])).toEqual({
        selectedServiceIds: ['s2'],
        selectedCategoryId: SESSION_UNSET,
        selectedDoctorId: SESSION_UNSET,
        selectedStartAt: SESSION_UNSET,
      });
    });

    it('picking a specific doctor, a clinic or a branch ends "any doctor" mode', () => {
      expect(doctorSelectedPatch('d1').selectedDoctorMode).toBe(SESSION_UNSET);
      expect(clinicSelectedPatch('c1').selectedDoctorMode).toBe(SESSION_UNSET);
      expect(branchSelectedPatch('c1', 'b1').selectedDoctorMode).toBe(
        SESSION_UNSET,
      );
      expect(servicesSelectedPatch(['s1'], false).selectedDoctorMode).toBe(
        SESSION_UNSET,
      );
    });
  });
});
