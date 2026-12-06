import { displayName, PublicReviewsService } from './public-reviews.service';

/**
 * Spec 022 (T062) — public verified reviews: the flag, PUBLISHED only, an eligible clinic or doctor
 * only, and nothing about the author beyond a first name and an initial.
 */
describe('PublicReviewsService', () => {
  const CLINIC = '11111111-1111-4111-8111-111111111111';
  const REVIEW = '22222222-2222-4222-8222-222222222222';

  function build(enabled = true) {
    const dataSource = { query: jest.fn() };
    const config = {
      get: jest.fn((k: string) =>
        k === 'PUBLIC_REVIEWS_ENABLED' ? String(enabled) : undefined,
      ),
    };
    return {
      service: new PublicReviewsService(dataSource as never, config as never),
      dataSource,
    };
  }

  const item = (over: Record<string, unknown> = {}) => ({
    id: REVIEW,
    rating: 5,
    doctor_rating: 4,
    comment: 'Great care',
    reply: null,
    created_at: new Date('2026-11-20T10:00:00Z'),
    cursor_at: '2026-11-20T10:00:00.000000',
    full_name: 'Mohammed Ali Hassan',
    phone: '+966500000000',
    ...over,
  });

  it('off: the routes are a 404 and summaries are null, without touching the database', async () => {
    const { service, dataSource } = build(false);
    await expect(service.clinicReviews('noor', {})).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(service.doctorReviews('dr-amal', {})).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(await service.clinicDetailSummary(CLINIC)).toBeNull();
    expect(await service.doctorSummary('staff')).toBeNull();
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it('a clinic the public pages do not offer is a 404', async () => {
    const { service, dataSource } = build();
    dataSource.query.mockResolvedValueOnce([]);
    await expect(service.clinicReviews('hidden', {})).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(dataSource.query.mock.calls[0][0]).toContain(
      "t.approval_status = 'APPROVED'",
    );
  });

  it('lists PUBLISHED reviews only, with the author reduced to a first name and an initial', async () => {
    const { service, dataSource } = build();
    dataSource.query
      .mockResolvedValueOnce([{ id: CLINIC }])
      .mockResolvedValueOnce([item(), item({ id: CLINIC })])
      .mockResolvedValueOnce([{ average: '4.5', count: 2 }]);
    const out = await service.clinicReviews('noor', { limit: 1 });
    const sql = dataSource.query.mock.calls[1][0] as string;
    expect(sql).toContain(`r."status" = 'PUBLISHED'`);
    expect(sql).toContain('r."tenantId" = $1');
    expect(out.items).toEqual([
      {
        displayName: 'Mohammed H.',
        clinicRating: 5,
        doctorRating: 4,
        comment: 'Great care',
        reply: null,
        createdAt: '2026-11-20T10:00:00.000Z',
        verified: true,
      },
    ]);
    expect(out.summary).toEqual({ average: 4.5, count: 2 });
    expect(out.nextCursor).not.toBeNull();

    dataSource.query
      .mockResolvedValueOnce([{ id: CLINIC }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ average: null, count: 0 }]);
    const next = await service.clinicReviews('noor', {
      cursor: out.nextCursor!,
      limit: 1,
    });
    expect(dataSource.query.mock.calls[4][1]).toEqual([
      CLINIC,
      '2026-11-20T10:00:00.000000',
      REVIEW,
      2,
    ]);
    expect(next.summary).toEqual({ average: null, count: 0 });
  });

  it('rejects a forged cursor', async () => {
    const { service, dataSource } = build();
    dataSource.query.mockResolvedValueOnce([{ id: CLINIC }]);
    await expect(
      service.clinicReviews('noor', {
        cursor: Buffer.from("x'; drop|y").toString('base64url'),
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("a doctor's page averages the doctor ratings of their visits", async () => {
    const { service, dataSource } = build();
    dataSource.query
      .mockResolvedValueOnce([{ id: 'staff-1' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ average: '3.0', count: 1 }]);
    const out = await service.doctorReviews('dr-amal', {});
    expect(dataSource.query.mock.calls[1][0]).toContain('r."staffId" = $1');
    expect(dataSource.query.mock.calls[2][0]).toContain(
      'AVG(r."doctor_rating")',
    );
    expect(out.summary).toEqual({ average: 3, count: 1 });
  });

  it('the clinic detail summary lists listed doctors with ratings', async () => {
    const { service, dataSource } = build();
    dataSource.query
      .mockResolvedValueOnce([{ average: '4.2', count: 5 }])
      .mockResolvedValueOnce([{ slug: 'dr-amal', average: '4.0', count: 3 }]);
    expect(await service.clinicDetailSummary(CLINIC)).toEqual({
      clinic: { average: 4.2, count: 5 },
      doctors: [{ slug: 'dr-amal', average: 4, count: 3 }],
    });
  });

  it.each([
    ['Mohammed Ali Hassan', 'Mohammed H.'],
    ['سارة أحمد', 'سارة أ.'],
    ['Lina', 'Lina'],
    ['  ', 'Verified patient'],
    [null, 'Verified patient'],
  ])('displayName(%p) = %p', (input, expected) => {
    expect(displayName(input)).toBe(expected);
  });
});
