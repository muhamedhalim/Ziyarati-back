import { PATIENT_ACCOUNT_ERASURE_STEPS } from '../data-governance/patient-account-erasure.registry';
import { AccountService } from './account.service';

/**
 * Spec 022 (T056) — the patient's own account: edit (email uniqueness, identity-document rules,
 * blind index) and deletion (the erasure plan, in order, in one transaction).
 */
describe('AccountService', () => {
  const ME = { id: 'pat-1', sid: 's' };

  function build({
    enabled = true,
    patient = {
      id: 'pat-1',
      full_name: 'Sara',
      email: null,
      nationality_code: null,
      national_id: null,
      national_id_type: null,
    } as Record<string, unknown> | null,
    emailTaken = false,
  } = {}) {
    const em = { query: jest.fn().mockResolvedValue(undefined) };
    const repo = {
      findOne: jest.fn().mockResolvedValue(patient),
      save: jest.fn(async (p: unknown) => p),
      query: jest.fn().mockResolvedValue(emailTaken ? [{ '?column?': 1 }] : []),
      manager: {
        transaction: jest.fn(async (work: (e: typeof em) => unknown) =>
          work(em),
        ),
      },
    };
    const auth = { me: jest.fn().mockResolvedValue({ id: 'pat-1' }) };
    const config = { get: jest.fn(() => (enabled ? 'true' : undefined)) };
    const crypto = { blindIndex: jest.fn(() => 'bidx') };
    const service = new AccountService(
      repo as never,
      auth as never,
      config as never,
      crypto as never,
    );
    return { service, repo, em, auth, crypto };
  }

  it('is a 404 while the portal flag is off', async () => {
    const { service } = build({ enabled: false });
    await expect(service.update(ME, { fullName: 'X' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(service.remove(ME)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('edits the profile and answers the /patient/me view', async () => {
    const { service, repo, auth } = build();
    await service.update(ME, {
      fullName: 'Sara Ali',
      preferredLocale: 'ar',
      gender: 'female',
    });
    expect(repo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        full_name: 'Sara Ali',
        preferred_locale: 'ar',
        gender: 'female',
      }),
    );
    expect(auth.me).toHaveBeenCalledWith('pat-1');
  });

  it('an email used by another live account is a generic 409', async () => {
    const { service, repo } = build({ emailTaken: true });
    await expect(service.update(ME, { email: 'a@b.co' })).rejects.toMatchObject(
      {
        publicContext: { reason: 'EMAIL_UNAVAILABLE' },
      },
    );
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('stores the document with a blind index scoped to the patient', async () => {
    const { service, repo, crypto } = build();
    await service.update(ME, {
      nationalityCode: 'SA',
      documentType: 'NATIONAL_ID',
      documentNumber: '1000000008',
    });
    expect(crypto.blindIndex).toHaveBeenCalledWith(
      'patient:pat-1',
      '1000000008',
    );
    expect(repo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        national_id: '1000000008',
        national_id_type: 'NATIONAL_ID',
        national_id_bidx: 'bidx',
      }),
    );
  });

  it('Saudi ⇔ National ID, also when only the nationality changes', async () => {
    await expect(
      build().service.update(ME, {
        nationalityCode: 'SA',
        documentType: 'IQAMA',
        documentNumber: '2000000001',
      }),
    ).rejects.toMatchObject({
      publicContext: { reason: 'SAUDI_REQUIRES_NATIONAL_ID' },
    });
    await expect(
      build({
        patient: {
          id: 'pat-1',
          nationality_code: 'SA',
          national_id: '1000000008',
          national_id_type: 'NATIONAL_ID',
        },
      }).service.update(ME, { nationalityCode: 'EG' }),
    ).rejects.toMatchObject({
      publicContext: { reason: 'NATIONAL_ID_REQUIRES_SAUDI' },
    });
  });

  it('null removes the document', async () => {
    const { service, repo } = build({
      patient: {
        id: 'pat-1',
        nationality_code: 'SA',
        national_id: '1000000008',
        national_id_type: 'NATIONAL_ID',
      },
    });
    await service.update(ME, { documentNumber: null });
    expect(repo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        national_id: null,
        national_id_type: null,
        national_id_bidx: null,
      }),
    );
  });

  it('deletion runs every erasure statement, in order, in one transaction, bound to the patient', async () => {
    const { service, repo, em } = build();
    await service.remove(ME);
    expect(repo.manager.transaction).toHaveBeenCalledTimes(1);
    const expected = PATIENT_ACCOUNT_ERASURE_STEPS.filter((s) => s.sql).map(
      (s) => s.sql,
    );
    expect(em.query.mock.calls.map(([sql]) => sql)).toEqual(expected);
    for (const [, params] of em.query.mock.calls)
      expect(params).toEqual(['pat-1']);
  });
});
