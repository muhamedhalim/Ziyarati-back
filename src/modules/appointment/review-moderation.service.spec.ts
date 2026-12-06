import {
  REVIEW_REPORT_QUEUE_THRESHOLD,
  ReviewModerationService,
} from './review-moderation.service';

/**
 * Spec 022 (T063) — moderation transitions, the audit row in the same transaction, and clinic
 * reports scoped to the clinic's own reviews.
 */
describe('ReviewModerationService', () => {
  const REVIEW = '11111111-1111-4111-8111-111111111111';
  const ADMIN = 'admin-1';

  function build(current: { status: string; tenantId: string } | null) {
    const em = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FOR UPDATE') && sql.startsWith('SELECT "status"'))
          return current ? [current] : [];
        if (sql.includes('FOR UPDATE'))
          return current ? [{ '?column?': 1 }] : [];
        if (sql.includes('RETURNING "report_count"'))
          return [[{ count: 2 }], 1];
        return [];
      }),
    };
    const dataSource = {
      query: jest.fn(),
      transaction: jest.fn(async (fn: (e: unknown) => unknown) => fn(em)),
    };
    const audit = { record: jest.fn() };
    return {
      service: new ReviewModerationService(dataSource as never, audit as never),
      em,
      dataSource,
      audit,
    };
  }

  it.each([
    ['hide', 'PUBLISHED', 'HIDDEN', 'platform_admin.review.hide'],
    ['hide', 'PENDING_CHECK', 'HIDDEN', 'platform_admin.review.hide'],
    ['restore', 'HIDDEN', 'PUBLISHED', 'platform_admin.review.restore'],
    ['publish', 'PENDING_CHECK', 'PUBLISHED', 'platform_admin.review.publish'],
  ] as const)(
    '%s: %s → %s, audited in the same transaction',
    async (decision, from, to, action) => {
      const { service, em, audit } = build({
        status: from,
        tenantId: 'clinic-a',
      });
      const out = await service.decide(REVIEW, ADMIN, decision, 'checked');
      expect(out).toEqual({ id: REVIEW, status: to });
      const update = em.query.mock.calls.find((c) =>
        String(c[0]).startsWith('UPDATE'),
      ) as unknown as [string, unknown[]];
      expect(update[1]).toEqual([REVIEW, to, ADMIN, 'checked']);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action,
          userId: ADMIN,
          entityType: 'CustomerReview',
          entityId: REVIEW,
          tenantId: 'clinic-a',
          before: { status: from },
        }),
        em,
      );
    },
  );

  it.each([
    ['restore', 'PUBLISHED'],
    ['publish', 'HIDDEN'],
    ['hide', 'REMOVED_BY_PATIENT'],
    ['restore', 'REMOVED_BY_PATIENT'],
  ] as const)(
    '%s from %s is a 409 and changes nothing',
    async (decision, from) => {
      const { service, em, audit } = build({
        status: from,
        tenantId: 'clinic-a',
      });
      await expect(
        service.decide(REVIEW, ADMIN, decision, 'x'),
      ).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(
        em.query.mock.calls.some((c) => String(c[0]).startsWith('UPDATE')),
      ).toBe(false);
      expect(audit.record).not.toHaveBeenCalled();
    },
  );

  it('an unknown review is a 404', async () => {
    const { service } = build(null);
    await expect(
      service.decide(REVIEW, ADMIN, 'hide', 'x'),
    ).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("a clinic reports only its own clinic's review, once per staff member", async () => {
    const { service, em } = build({
      status: 'PUBLISHED',
      tenantId: 'clinic-a',
    });
    const out = await service.report(
      'clinic-a',
      REVIEW,
      'staff-1',
      'FAKE',
      'never visited',
    );
    expect(out).toEqual({ reportCount: 2 });
    const [lookup, insert] = em.query.mock.calls as unknown as Array<
      [string, unknown[]]
    >;
    expect(lookup[0]).toContain('"tenantId" = $2');
    expect(lookup[1]).toEqual([REVIEW, 'clinic-a']);
    expect(insert[0]).toContain(
      'ON CONFLICT ("review_id", "reported_by") DO NOTHING',
    );

    const other = build(null);
    await expect(
      other.service.report('clinic-b', REVIEW, 'staff-9', 'FAKE'),
    ).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('the queue filters by status, clinic and the report threshold, with bound parameters', async () => {
    const { service, dataSource } = build(null);
    dataSource.query
      .mockResolvedValueOnce([
        {
          id: REVIEW,
          rating: 1,
          doctor_rating: null,
          comment: 'bad',
          reply: null,
          status: 'PUBLISHED',
          check_flags: null,
          report_count: 3,
          moderation_reason: null,
          created_at: new Date('2026-11-01T00:00:00Z'),
          published_at: new Date('2026-11-01T00:00:00Z'),
          patient_id: 'pat-1',
          tenant_id: 'clinic-a',
          tenant_name: 'Noor',
          tenant_slug: 'noor',
          doctor_name: null,
          author_name: 'Sara Ali',
          report_reasons: ['FAKE'],
        },
      ])
      .mockResolvedValueOnce([{ total: 1 }]);
    const out = await service.list({
      status: 'PUBLISHED',
      reported: true,
      page: 2,
      limit: 10,
    });
    expect(dataSource.query.mock.calls[0][1]).toEqual([
      'PUBLISHED',
      null,
      REVIEW_REPORT_QUEUE_THRESHOLD,
      10,
      10,
    ]);
    expect(out.total).toBe(1);
    expect(out.data[0]).toMatchObject({
      id: REVIEW,
      clinic: { name: 'Noor' },
      verifiedPatient: true,
      reportCount: 3,
      reportReasons: ['FAKE'],
      checkFlags: [],
    });
  });
});
