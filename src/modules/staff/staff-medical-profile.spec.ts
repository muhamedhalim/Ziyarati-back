import { ProfessionalTitle } from '../../entities/Staff/professional-title.enum';
import { parseProfessionalTitle } from '../../entities/Staff/professional-title.enum';
import { AppError } from '../../common/errors';
import { ROLE } from '../../rbac/rbac.constants';
import {
  type MedicalProfileCurrent,
  type MedicalProfileInput,
  NO_MEDICAL_PROFILE,
  resolveMedicalProfileChange,
} from './staff-medical-profile';

const ID = '11111111-1111-4111-8111-111111111111';
const complete: MedicalProfileInput = {
  professionalTitle: ProfessionalTitle.CONSULTANT,
  classificationIds: [ID],
};
const provider: MedicalProfileCurrent = {
  isMedicalProvider: true,
  professionalTitle: ProfessionalTitle.SPECIALIST,
  classificationCount: 2,
};

const resolve = (
  roles: string[],
  input: MedicalProfileInput,
  extra: Partial<Parameters<typeof resolveMedicalProfileChange>[0]> = {},
) =>
  resolveMedicalProfileChange({
    roleSlugs: roles,
    becomingDoctor: false,
    leavingDoctor: false,
    current: NO_MEDICAL_PROFILE,
    input,
    ...extra,
  });

const reason = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (err) {
    return (err as AppError).publicContext?.reason;
  }
  return 'no error';
};

describe('resolveMedicalProfileChange', () => {
  it('a new doctor needs a grade and at least one classification', () => {
    for (const input of [
      {},
      { professionalTitle: ProfessionalTitle.PHYSICIAN },
      { classificationIds: [ID] },
      { ...complete, classificationIds: [] },
    ]) {
      expect(
        reason(() => resolve([ROLE.DOCTOR], input, { becomingDoctor: true })),
      ).toBe('MEDICAL_PROFILE_REQUIRED');
    }
    expect(
      resolve([ROLE.DOCTOR], complete, { becomingDoctor: true }),
    ).toMatchObject({ kind: 'set', isMedicalProvider: true });
  });

  it('a doctor cannot switch the profile off', () => {
    expect(
      reason(() =>
        resolve(
          [ROLE.DOCTOR],
          { isMedicalProvider: false },
          { current: provider },
        ),
      ),
    ).toBe('MEDICAL_PROFILE_REQUIRED');
  });

  it('an edit that does not touch the profile keeps it, even when incomplete', () => {
    expect(resolve([ROLE.DOCTOR], {})).toEqual({ kind: 'keep' });
  });

  it('a partial edit reuses the stored grade and links', () => {
    expect(
      resolve(
        [ROLE.DOCTOR],
        { professionalTitle: ProfessionalTitle.CONSULTANT },
        { current: provider },
      ),
    ).toMatchObject({
      professionalTitle: ProfessionalTitle.CONSULTANT,
      classificationIds: undefined,
    });
  });

  it('the owner is not a provider until they opt in', () => {
    expect(resolve([ROLE.OWNER], {})).toEqual({ kind: 'keep' });
    expect(
      reason(() => resolve([ROLE.OWNER], { isMedicalProvider: true })),
    ).toBe('MEDICAL_PROFILE_REQUIRED');
    expect(
      resolve([ROLE.OWNER], { isMedicalProvider: true, ...complete }),
    ).toMatchObject({ kind: 'set', isMedicalProvider: true });
    expect(
      resolve(
        [ROLE.OWNER],
        { isMedicalProvider: false },
        { current: provider },
      ),
    ).toMatchObject({
      isMedicalProvider: false,
      professionalTitle: ProfessionalTitle.SPECIALIST,
    });
  });

  it.each([ROLE.NURSE, ROLE.BRANCH_MANAGER, ROLE.RECEPTIONIST, 'other'])(
    '%s cannot hold a medical profile',
    (role) => {
      for (const input of [{ isMedicalProvider: true }, complete]) {
        expect(reason(() => resolve([role], input))).toBe(
          'MEDICAL_PROFILE_NOT_ALLOWED',
        );
      }
      expect(resolve([role], {})).toEqual({ kind: 'keep' });
    },
  );

  it('moving a doctor to another role clears the profile', () => {
    expect(
      resolve([ROLE.NURSE], {}, { leavingDoctor: true, current: provider }),
    ).toEqual({ kind: 'clear' });
  });
});

describe('parseProfessionalTitle', () => {
  it('reads codes and English or Arabic labels, hamza-insensitive', () => {
    expect(parseProfessionalTitle('consultant')).toBe('CONSULTANT');
    expect(parseProfessionalTitle(' Specialist ')).toBe('SPECIALIST');
    expect(parseProfessionalTitle('اخصائي')).toBe('SPECIALIST');
    expect(parseProfessionalTitle('طبيب')).toBe('PHYSICIAN');
  });
  it('does not guess', () => {
    expect(parseProfessionalTitle('Dermatologist')).toBeUndefined();
    expect(parseProfessionalTitle('')).toBeUndefined();
  });
});
