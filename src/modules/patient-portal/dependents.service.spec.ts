import { IsNull } from 'typeorm';

import {
  DependentsService,
  MAX_DEPENDENTS,
  maskDocument,
} from './dependents.service';

/**
 * Spec 022 (T052) — family members: owner-only (404 otherwise), the identity-document matrix
 * (US4 scenario 1: Saudi ⇒ National ID), the cap of ten, masking, and the flag.
 */
describe('DependentsService', () => {
  const ME = { id: 'pat-1', sid: 's' };
  const ID = '0d4f2a8e-3b1c-4c7d-9e2f-1a2b3c4d5e6f';

  const row = (over: Record<string, unknown> = {}) => ({
    id: ID,
    patient_id: 'pat-1',
    full_name: 'Lina Ali',
    date_of_birth: '2018-02-01',
    gender: 'female',
    relationship: 'DAUGHTER',
    nationality_code: 'SA',
    national_id: '1000000008',
    national_id_type: 'NATIONAL_ID',
    national_id_bidx: null,
    created_at: new Date(),
    ...over,
  });

  function build({
    enabled = true,
    live = [] as Array<Record<string, unknown>>,
    crypto = undefined as
      | { blindIndex: (scope: string, v: string) => string }
      | undefined,
  } = {}) {
    const repo = {
      find: jest.fn().mockResolvedValue(live),
      findOne: jest.fn(
        async ({ where }: { where: { id: string; patient_id: string } }) =>
          live.find(
            (d) => d.id === where.id && d.patient_id === where.patient_id,
          ) ?? null,
      ),
      create: jest.fn((v: Record<string, unknown>) => ({ ...v })),
      save: jest.fn(async (v: Record<string, unknown>) => ({
        id: 'new-id',
        ...v,
      })),
      softDelete: jest.fn().mockResolvedValue(undefined),
      manager: {
        transaction: jest.fn(async (work: (em: unknown) => unknown) =>
          work({ query: em.query, getRepository: () => repo }),
        ),
      },
    };
    const em = { query: jest.fn().mockResolvedValue([]) };
    const config = {
      get: jest.fn(() => (enabled ? 'true' : undefined)),
    };
    const service = new DependentsService(
      repo as never,
      config as never,
      crypto as never,
    );
    return { service, repo, em };
  }

  const CREATE = {
    fullName: 'Lina Ali',
    dateOfBirth: '2018-02-01',
    gender: 'female' as const,
    relationship: 'DAUGHTER' as const,
    nationalityCode: 'SA',
    documentType: 'NATIONAL_ID' as const,
    documentNumber: '1000000008',
  };

  it('is a 404 while the portal flag is off', async () => {
    const { service, repo } = build({ enabled: false });
    await expect(service.list(ME)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.create(ME, CREATE)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(repo.find).not.toHaveBeenCalled();
  });

  it('lists only my live dependants, masked, with residency derived from the document', async () => {
    const { service, repo } = build({
      live: [
        row(),
        row({
          id: 'b',
          nationality_code: 'EG',
          national_id: '2000000001',
          national_id_type: 'IQAMA',
        }),
        row({
          id: 'c',
          nationality_code: 'GB',
          national_id: 'P1234567',
          national_id_type: 'PASSPORT',
        }),
        row({ id: 'd', national_id: null, national_id_type: null }),
      ],
    });
    const out = await service.list(ME);
    expect(repo.find).toHaveBeenCalledWith({
      where: { patient_id: 'pat-1', deleted_at: IsNull() },
      order: { created_at: 'ASC' },
    });
    expect(out.map((d) => [d.documentMasked, d.residency])).toEqual([
      ['******0008', 'CITIZEN'],
      ['******0001', 'RESIDENT'],
      ['******4567', 'VISITOR'],
      [null, null],
    ]);
    expect(JSON.stringify(out)).not.toContain('1000000008');
    expect(out[0]).not.toHaveProperty('national_id');
  });

  it('adds a dependant under the per-patient lock, with a patient-scoped blind index', async () => {
    const blindIndex = jest.fn(() => 'v1.idx');
    const { service, repo, em } = build({ crypto: { blindIndex } });
    const out = await service.create(ME, CREATE);

    expect(em.query).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      ['patient-dependents:pat-1'],
    );
    expect(blindIndex).toHaveBeenCalledWith('patient:pat-1', '1000000008');
    expect(repo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        patient_id: 'pat-1',
        national_id: '1000000008',
        national_id_type: 'NATIONAL_ID',
        national_id_bidx: 'v1.idx',
      }),
    );
    expect(out).toMatchObject({
      documentMasked: '******0008',
      residency: 'CITIZEN',
    });
  });

  it.each([
    [
      'Saudi with an iqama',
      {
        nationalityCode: 'SA',
        documentType: 'IQAMA',
        documentNumber: '2000000001',
      },
      'SAUDI_REQUIRES_NATIONAL_ID',
    ],
    [
      'Saudi with a passport',
      {
        nationalityCode: 'SA',
        documentType: 'PASSPORT',
        documentNumber: 'P1234567',
      },
      'SAUDI_REQUIRES_NATIONAL_ID',
    ],
    [
      'non-Saudi with a National ID',
      {
        nationalityCode: 'EG',
        documentType: 'NATIONAL_ID',
        documentNumber: '1000000008',
      },
      'NATIONAL_ID_REQUIRES_SAUDI',
    ],
    [
      'a number that does not fit its type',
      {
        nationalityCode: 'EG',
        documentType: 'IQAMA',
        documentNumber: '1000000008',
      },
      'DOCUMENT_INVALID',
    ],
    [
      'a type without a number',
      {
        nationalityCode: 'EG',
        documentType: 'PASSPORT',
        documentNumber: undefined,
      },
      'DOCUMENT_INVALID',
    ],
  ])('refuses %s (422)', async (_label, doc, reason) => {
    const { service, repo } = build();
    await expect(
      service.create(ME, { ...CREATE, ...(doc as object) }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      publicContext: { reason },
    });
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('accepts a dependant without a document, and infers a Saudi number type', async () => {
    const a = build();
    await a.service.create(ME, {
      ...CREATE,
      documentType: undefined,
      documentNumber: undefined,
    });
    expect(a.repo.save).toHaveBeenCalledWith(
      expect.objectContaining({ national_id: null, national_id_type: null }),
    );

    const b = build();
    await b.service.create(ME, { ...CREATE, documentType: undefined });
    expect(b.repo.save).toHaveBeenCalledWith(
      expect.objectContaining({ national_id_type: 'NATIONAL_ID' }),
    );
  });

  it(`refuses an eleventh dependant and the same document twice`, async () => {
    const full = build({
      live: Array.from({ length: MAX_DEPENDENTS }, (_, i) =>
        row({ id: `d${i}`, national_id: null }),
      ),
    });
    await expect(full.service.create(ME, CREATE)).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      publicContext: { reason: 'DEPENDENT_LIMIT', max: 10 },
    });

    const dup = build({ live: [row({ id: 'other' })] });
    await expect(dup.service.create(ME, CREATE)).rejects.toMatchObject({
      code: 'CONFLICT',
      publicContext: { reason: 'DEPENDENT_DUPLICATE' },
    });
  });

  it("another patient's dependant, a removed one or a malformed id is the same 404", async () => {
    const { service, repo } = build({
      live: [row({ patient_id: 'pat-2' })],
    });
    for (const id of [ID, 'not-a-uuid']) {
      await expect(service.get(ME, id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(
        service.update(ME, id, { fullName: 'x' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(service.remove(ME, id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(service.bookable('pat-1', id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
    expect(repo.findOne).toHaveBeenCalledWith({
      where: { id: ID, patient_id: 'pat-1', deleted_at: IsNull() },
    });
    expect(repo.save).not.toHaveBeenCalled();
    expect(repo.softDelete).not.toHaveBeenCalled();
  });

  it('updates part of a dependant; a changed nationality is checked against the stored document', async () => {
    const { service, repo } = build({ live: [row()] });
    await expect(
      service.update(ME, ID, { nationalityCode: 'EG' }),
    ).rejects.toMatchObject({
      publicContext: { reason: 'NATIONAL_ID_REQUIRES_SAUDI' },
    });

    const out = await service.update(ME, ID, {
      fullName: 'Lina A.',
      nationalityCode: 'EG',
      documentType: 'IQAMA',
      documentNumber: '2000000001',
    });
    expect(out).toMatchObject({
      fullName: 'Lina A.',
      documentType: 'IQAMA',
      documentMasked: '******0001',
      residency: 'RESIDENT',
    });
    expect(repo.save).toHaveBeenCalledTimes(1);
  });

  it('null clears the document', async () => {
    const { service } = build({ live: [row()] });
    const out = await service.update(ME, ID, { documentNumber: null });
    expect(out).toMatchObject({
      documentType: null,
      documentMasked: null,
      residency: null,
    });
  });

  it('removal is a soft delete of my own row only', async () => {
    const { service, repo } = build({ live: [row()] });
    await service.remove(ME, ID);
    expect(repo.softDelete).toHaveBeenCalledWith({
      id: ID,
      patient_id: 'pat-1',
    });
  });

  it('the booking read hands over the document for the clinic record', async () => {
    const { service } = build({ live: [row()] });
    await expect(service.bookable('pat-1', ID)).resolves.toEqual({
      id: ID,
      fullName: 'Lina Ali',
      dateOfBirth: '2018-02-01',
      gender: 'female',
      nationalityCode: 'SA',
      nationalId: '1000000008',
      nationalIdType: 'NATIONAL_ID',
    });
  });

  it('masks to the last four characters behind a fixed prefix', () => {
    expect(maskDocument('P12')).toBe('******P12');
    expect(maskDocument(null)).toBeNull();
  });
});
