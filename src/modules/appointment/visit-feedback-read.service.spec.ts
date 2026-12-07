import { VisitFeedbackReadService } from './visit-feedback-read.service';
import { VisitFeedbackController } from './visit-feedback.controller';
import { PERMISSIONS_KEY } from '../auth/decorators/permissions.decorator';
import { PERMISSION } from '../../rbac/rbac.constants';

/**
 * Gap 8 (WhatsApp journey audit) — the clinic's read of private visit
 * feedback. The SQL is asserted directly: the tenant predicate on the table
 * AND on each join is the boundary that keeps another clinic's patients out.
 */
const TENANT = 'tenant-1';

function build(
  rows: Array<Record<string, unknown>> = [],
  counts: Array<{ answer: string; n: string }> = [],
) {
  const query = jest
    .fn()
    .mockImplementation(async (sql: string) =>
      sql.includes('GROUP BY') ? counts : rows,
    );
  const service = new VisitFeedbackReadService({ query } as never);
  return { service, query };
}

const ROW = {
  id: 'fb-1',
  answer: 'NEEDS_IMPROVEMENT',
  answer_text: 'Needs improvement',
  created_at: new Date('2026-12-01T10:00:00Z'),
  updated_at: new Date('2026-12-01T10:05:00Z'),
  appointment_id: 'appt-1',
  start_at: new Date('2026-12-01T08:00:00Z'),
  customer_id: 'cust-1',
  full_name: 'Sara Ali',
};

describe('VisitFeedbackReadService.list', () => {
  it('returns the page with the patient id and name only, and counts per answer', async () => {
    const { service } = build(
      [ROW],
      [
        { answer: 'EXCELLENT', n: '5' },
        { answer: 'NEEDS_IMPROVEMENT', n: '1' },
      ],
    );

    const res = await service.list(TENANT, { page: 1, limit: 20 });

    expect(res.data).toEqual([
      {
        id: 'fb-1',
        answer: 'NEEDS_IMPROVEMENT',
        answer_text: 'Needs improvement',
        created_at: ROW.created_at,
        updated_at: ROW.updated_at,
        appointment: { id: 'appt-1', start_at: ROW.start_at },
        customer: { id: 'cust-1', full_name: 'Sara Ali' },
      },
    ]);
    expect(res.counts).toEqual({
      EXCELLENT: 5,
      GOOD: 0,
      NEEDS_IMPROVEMENT: 1,
      OTHER: 0,
    });
    expect(res.total).toBe(6);
    expect(res).toMatchObject({ page: 1, limit: 20 });
  });

  it('scopes the table and both joins to the caller tenant', async () => {
    const { service, query } = build();

    await service.list(TENANT, { page: 1, limit: 20 });

    const [listSql, listParams] = query.mock.calls[0];
    expect(listSql).toContain('WHERE f."tenant_id" = $1');
    expect(listSql).toContain('a."tenantId" = f."tenant_id"');
    expect(listSql).toContain('c."tenantId" = f."tenant_id"');
    expect(listParams).toEqual([TENANT, null, 20, 0]);
    const [countSql, countParams] = query.mock.calls[1];
    expect(countSql).toContain('WHERE "tenant_id" = $1');
    expect(countParams).toEqual([TENANT]);
  });

  it('filters by answer as a bound parameter, and totals only that answer', async () => {
    const { service, query } = build(
      [],
      [
        { answer: 'EXCELLENT', n: '5' },
        { answer: 'NEEDS_IMPROVEMENT', n: '2' },
      ],
    );

    const res = await service.list(TENANT, {
      answer: 'NEEDS_IMPROVEMENT',
      page: 1,
      limit: 20,
    });

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('f."answer" = $2');
    expect(params).toEqual([TENANT, 'NEEDS_IMPROVEMENT', 20, 0]);
    expect(res.total).toBe(2);
  });

  it('binds integer LIMIT/OFFSET, clamped whatever the caller passes', async () => {
    const { service, query } = build();

    await service.list(TENANT, { page: 3, limit: 10 });
    expect(query.mock.calls[0][0]).toContain('LIMIT $3 OFFSET $4');
    expect(query.mock.calls[0][1]).toEqual([TENANT, null, 10, 20]);

    await service.list(TENANT, {
      page: '1; DROP TABLE x' as never,
      limit: 5000 as never,
    });
    expect(query.mock.calls[2][1]).toEqual([TENANT, null, 100, 0]);
  });

  it('a patient record that is gone (erased) shows as no patient, not an error', async () => {
    const { service } = build([{ ...ROW, customer_id: null, full_name: null }]);

    const res = await service.list(TENANT, { page: 1, limit: 20 });

    expect(res.data[0].customer).toBeNull();
  });
});

describe('VisitFeedbackController', () => {
  it('requires reviews.read, like the review list', () => {
    const perms = Reflect.getMetadata(
      PERMISSIONS_KEY,
      VisitFeedbackController.prototype.list,
    );
    expect(perms).toEqual([PERMISSION.REVIEWS_READ]);
  });
});
