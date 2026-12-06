import { AppError } from '../../common/errors';
import {
  PatientReviewsService,
  REVIEW_DAILY_CAP,
  reviewWindowState,
} from './patient-reviews.service';

/**
 * Spec 022 (T061) — contracts/reviews.md rules 1–6 around the SQL (which runs against Postgres in
 * `test/integration/patient-reviews.int-spec.ts`).
 */
describe('PatientReviewsService', () => {
  const ME = { id: 'pat-1', sid: 'sid-1' };
  const APPT = '11111111-1111-4111-8111-111111111111';
  const REVIEW = '22222222-2222-4222-8222-222222222222';
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);

  const appt = (over: Record<string, unknown> = {}) => ({
    id: APPT,
    tenantId: 'clinic-a',
    status: 'COMPLETED',
    completed_at: hoursAgo(5),
    end_at: hoursAgo(5),
    customerId: 'cust-1',
    staffId: 'staff-1',
    branchId: 'branch-1',
    ...over,
  });

  function build(
    opts: {
      appointment?: unknown;
      portal?: boolean;
      reviews?: boolean;
      today?: number;
      previous?: string[];
      inserted?: unknown[];
    } = {},
  ) {
    const em = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('pg_advisory_xact_lock')) return [];
        if (sql.includes('COUNT(*)')) return [{ count: opts.today ?? 0 }];
        if (sql.startsWith('SELECT "comment"'))
          return (opts.previous ?? []).map((comment) => ({ comment }));
        if (sql.includes('INSERT INTO "customer_reviews"'))
          return opts.inserted ?? [{ id: REVIEW, status: 'PUBLISHED' }];
        throw new Error(`unexpected SQL ${sql}`);
      }),
    };
    const dataSource = {
      query: jest.fn(async () =>
        opts.appointment === undefined
          ? [appt()]
          : [opts.appointment].filter(Boolean),
      ),
      transaction: jest.fn(async (fn: (e: unknown) => unknown) => fn(em)),
    };
    const access = {
      resolve: jest.fn().mockResolvedValue({ allowed: opts.reviews ?? true }),
    };
    const config = {
      get: jest.fn((k: string) =>
        k === 'PATIENT_PORTAL_ENABLED'
          ? String(opts.portal ?? true)
          : undefined,
      ),
    };
    const service = new PatientReviewsService(
      dataSource as never,
      access as never,
      config as never,
    );
    return { service, dataSource, em, access };
  }

  const reason = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      const e = err as AppError;
      return {
        status: e.statusCode,
        reason: e.publicContext?.reason,
        detail: e.publicContext?.detail,
      };
    }
    throw new Error('expected a refusal');
  };

  it('is a 404 while the portal is off', async () => {
    const { service, dataSource } = build({ portal: false });
    expect(
      (await reason(service.submit(ME, APPT, { clinicRating: 5 }))).status,
    ).toBe(404);
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it('rule 1: only through my own or my dependant’s link — anything else is a 404', async () => {
    const { service, dataSource } = build({ appointment: null });
    expect(
      (await reason(service.submit(ME, APPT, { clinicRating: 5 }))).status,
    ).toBe(404);
    const [sql, params] = dataSource.query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain(`l."relationship" IN ('SELF', 'DEPENDENT')`);
    expect(sql).toContain('l."revoked_at" IS NULL');
    expect(params).toEqual([ME.id, APPT]);
    expect(
      (await reason(service.submit(ME, 'not-a-uuid', { clinicRating: 5 })))
        .status,
    ).toBe(404);
  });

  it('rule 2: completed, within 90 days', async () => {
    const booked = build({ appointment: appt({ status: 'CONFIRMED' }) });
    expect(
      await reason(booked.service.submit(ME, APPT, { clinicRating: 4 })),
    ).toEqual({
      status: 422,
      reason: 'REVIEW_NOT_ALLOWED',
      detail: 'NOT_COMPLETED',
    });
    const old = build({
      appointment: appt({ completed_at: hoursAgo(24 * 91) }),
    });
    expect(
      (await reason(old.service.submit(ME, APPT, { clinicRating: 4 }))).detail,
    ).toBe('WINDOW_EXPIRED');
    expect(
      reviewWindowState(
        appt({ completed_at: null, end_at: hoursAgo(24 * 89) }),
      ),
    ).toBeNull();
  });

  it('rule 3: a second review of the same visit is a 409', async () => {
    const { service } = build({ inserted: [] });
    expect(
      await reason(service.submit(ME, APPT, { clinicRating: 5 })),
    ).toMatchObject({
      status: 409,
      reason: 'REVIEW_EXISTS',
    });
  });

  it("rule 4: the clinic's plan must include reviews", async () => {
    const { service, access, dataSource } = build({ reviews: false });
    expect(
      await reason(service.submit(ME, APPT, { clinicRating: 5 })),
    ).toMatchObject({
      status: 422,
      reason: 'REVIEWS_DISABLED',
    });
    expect(access.resolve).toHaveBeenCalledWith('clinic-a', 'reviews');
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('rule 5: five reviews per patient per day', async () => {
    const { service, em } = build({ today: REVIEW_DAILY_CAP });
    expect(
      await reason(service.submit(ME, APPT, { clinicRating: 5 })),
    ).toMatchObject({
      status: 429,
      reason: 'REVIEW_DAILY_LIMIT',
    });
    expect((em.query.mock.calls[0] as unknown[])[1]).toEqual([
      `patient-reviews:${ME.id}`,
    ]);
  });

  it('a clean review is published, linked to the visit, its doctor, branch and author', async () => {
    const { service, em } = build();
    const out = await service.submit(ME, APPT, {
      clinicRating: 5,
      doctorRating: 4,
      comment: 'Very kind staff and no waiting.',
    });
    expect(out).toEqual({ id: REVIEW, status: 'PUBLISHED' });
    const insert = em.query.mock.calls.find((c) =>
      String(c[0]).includes('INSERT'),
    ) as unknown as [string, unknown[]];
    expect(insert[1]).toEqual([
      'clinic-a',
      'cust-1',
      APPT,
      5,
      4,
      'Very kind staff and no waiting.',
      'staff-1',
      'branch-1',
      ME.id,
      'PUBLISHED',
      null,
    ]);
  });

  it('rule 6: a flagged comment waits for a moderator, with the flags recorded', async () => {
    const { service, em } = build({
      inserted: [{ id: REVIEW, status: 'PENDING_CHECK' }],
    });
    const out = await service.submit(ME, APPT, {
      clinicRating: 2,
      comment: 'Call me on 0501234567',
    });
    expect(out.status).toBe('PENDING_CHECK');
    const insert = em.query.mock.calls.find((c) =>
      String(c[0]).includes('INSERT'),
    ) as unknown as [string, unknown[]];
    expect(insert[1][9]).toBe('PENDING_CHECK');
    expect(JSON.parse(insert[1][10] as string)).toEqual(['CONTACT_PHONE']);
  });

  it('a doctor rating is dropped when the visit had no doctor', async () => {
    const { service, em } = build({ appointment: appt({ staffId: null }) });
    await service.submit(ME, APPT, { clinicRating: 5, doctorRating: 5 });
    const insert = em.query.mock.calls.find((c) =>
      String(c[0]).includes('INSERT'),
    ) as unknown as [string, unknown[]];
    expect(insert[1][4]).toBeNull();
  });

  describe('withdraw', () => {
    it('marks my review removed, keeping the row', async () => {
      const { service, dataSource } = build();
      dataSource.query.mockResolvedValueOnce([[], 1] as never);
      await service.withdraw(ME, REVIEW);
      const [sql, params] = dataSource.query.mock.calls[0] as unknown as [
        string,
        unknown[],
      ];
      expect(sql).toContain(`SET "status" = 'REMOVED_BY_PATIENT'`);
      expect(sql).toContain('"patient_id" = $2');
      expect(params).toEqual([REVIEW, ME.id]);
    });

    it("someone else's review is a 404; my already-withdrawn one is fine", async () => {
      const other = build();
      other.dataSource.query
        .mockResolvedValueOnce([[], 0] as never)
        .mockResolvedValueOnce([] as never);
      expect((await reason(other.service.withdraw(ME, REVIEW))).status).toBe(
        404,
      );

      const again = build();
      again.dataSource.query
        .mockResolvedValueOnce([[], 0] as never)
        .mockResolvedValueOnce([{ '?column?': 1 }] as never);
      await expect(again.service.withdraw(ME, REVIEW)).resolves.toBeUndefined();
    });
  });

  it('lists my reviews newest first with a keyset cursor', async () => {
    const { service, dataSource } = build();
    const row = (id: string) => ({
      id,
      rating: 5,
      doctor_rating: null,
      comment: null,
      reply: 'Thank you',
      status: 'PUBLISHED',
      created_at: new Date('2026-11-01T10:00:00Z'),
      cursor_at: '2026-11-01T10:00:00.000000',
      appointment_id: APPT,
      start_at: new Date('2026-10-30T09:00:00Z'),
      tenant_id: 'clinic-a',
      clinic_name: 'Noor Dental',
      clinic_slug: 'noor-dental',
      clinic_logo: null,
      doctor_name: 'Dr. Amal',
      doctor_slug: 'dr-amal',
    });
    dataSource.query.mockResolvedValueOnce([row(REVIEW), row(APPT)] as never);
    const page = await service.listMine(ME, { limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      id: REVIEW,
      clinic: { name: 'Noor Dental', slug: 'noor-dental' },
      clinicRating: 5,
      reply: 'Thank you',
    });
    expect(page.nextCursor).not.toBeNull();

    dataSource.query.mockResolvedValueOnce([] as never);
    await service.listMine(ME, { cursor: page.nextCursor!, limit: 1 });
    const [sql, params] = dataSource.query.mock.calls[1] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain(
      '(r."created_at", r."id") < ($2::timestamp, $3::uuid)',
    );
    expect(params).toEqual([ME.id, '2026-11-01T10:00:00.000000', REVIEW, 2]);
  });
});
