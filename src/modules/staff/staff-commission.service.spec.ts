import { StaffCommissionService } from './staff-commission.service';
import { CommissionType } from '../../entities/Staff/StaffCommission';

const TENANT = 't1';
const STAFF = 's1';

/**
 * P2-4 — the summary is aggregated in SQL (one row per distinct service ×
 * line price) instead of loading every completed appointment with its lines.
 * These tests pin the arithmetic that moved from per-line to per-group, and
 * the shape of the two statements it issues.
 */
describe('StaffCommissionService.summary (SQL-aggregated)', () => {
  const rule = (
    type: CommissionType,
    value: number,
    serviceId?: string,
  ): any => ({
    commission_type: type,
    commission_value: value,
    service: serviceId ? { id: serviceId } : null,
  });

  const build = (
    rules: any[],
    groups: Array<{
      serviceId: string | null;
      serviceName: string | null;
      price: string | null;
      lines: string;
    }>,
    appointmentsCount = 3,
  ) => {
    const qb: any = {};
    for (const m of [
      'where',
      'andWhere',
      'innerJoin',
      'leftJoin',
      'select',
      'addSelect',
      'groupBy',
      'addGroupBy',
      'orderBy',
      'addOrderBy',
    ]) {
      qb[m] = jest.fn().mockReturnValue(qb);
    }
    qb.getCount = jest.fn().mockResolvedValue(appointmentsCount);
    qb.getRawMany = jest.fn().mockResolvedValue(groups);

    const commissions: any = { find: jest.fn().mockResolvedValue(rules) };
    const staff: any = { exists: jest.fn().mockResolvedValue(true) };
    const appointments: any = {
      createQueryBuilder: jest.fn().mockImplementation(() => qb),
      // The old implementation; must no longer be used.
      find: jest.fn(),
    };
    return {
      svc: new StaffCommissionService(commissions, staff, appointments, {} as never, {} as never),
      appointments,
      qb,
    };
  };

  const query = { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' };

  it('multiplies the per-line rule by the line count of each (service, price) group', async () => {
    const { svc } = build(
      [rule(CommissionType.PERCENT, 10, 'svcA')],
      [
        // 4 lines at 100.00 → 4 × 10.00 = 40.00 commission, 400.00 base
        { serviceId: 'svcA', serviceName: 'Scaling', price: '100.00', lines: '4' },
        // 2 lines at 33.33 → 2 × 3.33 (rounded per line) = 6.66
        { serviceId: 'svcA', serviceName: 'Scaling', price: '33.33', lines: '2' },
      ],
    );
    const res = await svc.summary(TENANT, STAFF, query as never);
    expect(res.totalBaseAmount).toBe(466.66);
    expect(res.totalCommission).toBe(46.66);
    expect(res.breakdown).toEqual([
      {
        serviceId: 'svcA',
        serviceName: 'Scaling',
        count: 6,
        base: 466.66,
        commission: 46.66,
      },
    ]);
  });

  it('falls back to the staff default rule, and skips lines with no rule at all', async () => {
    const withDefault = build(
      [rule(CommissionType.FIXED, 5)],
      [{ serviceId: 'svcB', serviceName: 'Filling', price: '80.00', lines: '3' }],
    );
    const a = await withDefault.svc.summary(TENANT, STAFF, query as never);
    expect(a.totalCommission).toBe(15);
    expect(a.breakdown[0].count).toBe(3);

    const noRules = build(
      [],
      [{ serviceId: 'svcB', serviceName: 'Filling', price: '80.00', lines: '3' }],
    );
    const b = await noRules.svc.summary(TENANT, STAFF, query as never);
    expect(b.totalCommission).toBe(0);
    expect(b.totalBaseAmount).toBe(0);
    expect(b.breakdown).toEqual([]);
    // Appointments are still counted: they were completed, only unpaid-for.
    expect(b.appointmentsCount).toBe(3);
  });

  it('reports a line whose service no longer resolves as "unknown" under the default rule', async () => {
    const { svc } = build(
      [rule(CommissionType.PERCENT, 50), rule(CommissionType.FIXED, 9, 'svcA')],
      [{ serviceId: null, serviceName: null, price: '10.00', lines: '2' }],
    );
    const res = await svc.summary(TENANT, STAFF, query as never);
    expect(res.breakdown).toEqual([
      {
        serviceId: 'unknown',
        serviceName: undefined,
        count: 2,
        base: 20,
        commission: 10,
      },
    ]);
  });

  it('issues two aggregate statements and never loads appointment entities', async () => {
    const { svc, appointments, qb } = build([], []);
    await svc.summary(TENANT, STAFF, query as never);
    expect(appointments.find).not.toHaveBeenCalled();
    expect(qb.getCount).toHaveBeenCalledTimes(1);
    expect(qb.getRawMany).toHaveBeenCalledTimes(1);
    // Tenant and staff scoping are on both statements.
    const wheres = [...qb.where.mock.calls, ...qb.andWhere.mock.calls].map(
      (c: unknown[]) => String(c[0]),
    );
    expect(wheres.filter((w) => w.includes('"tenantId"'))).toHaveLength(2);
    expect(wheres.filter((w) => w.includes('"staffId"'))).toHaveLength(2);
  });
});
