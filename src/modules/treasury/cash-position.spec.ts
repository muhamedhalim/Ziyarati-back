import { queryCashFlowItems } from './cash-position';

describe('queryCashFlowItems', () => {
  const TENANT = 'tenant-1';
  const ACCOUNT = 'account-1';

  const run = async (window: Parameters<typeof queryCashFlowItems>[3]) => {
    const query = jest.fn().mockResolvedValue([
      { direction: 'OUT', category: 'REVERSAL', amount: '1.00', n: 1 },
      { direction: 'IN', category: 'TRANSFER', amount: '5.50', n: 2 },
      { direction: 'OUT', category: 'PATIENT_REFUND', amount: '2.25', n: 3 },
    ]);
    const items = await queryCashFlowItems({ query }, TENANT, ACCOUNT, window);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    return { sql: sql.replace(/\s+/g, ' '), params, items };
  };

  it.each([
    [
      'a business date',
      { businessDate: '2026-12-17' },
      '"business_date" = $3::date',
      '2026-12-17',
    ],
    [
      'a register shift',
      { shiftId: 'shift-1' },
      '"shiftId" = $3::uuid',
      'shift-1',
    ],
  ])(
    'filters by tenant, cash box and %s, binding every value',
    async (_label, window, filter, value) => {
      const { sql, params } = await run(window);
      expect(sql).toContain(
        `WHERE "tenantId" = $1 AND "accountId" = $2 AND ${filter} GROUP BY "direction", "category"`,
      );
      expect(sql).not.toContain(value);
      expect(params).toEqual([TENANT, ACCOUNT, value]);
    },
  );

  it('splits the rows by direction and lists them in reason order', async () => {
    const { items } = await run({ shiftId: 'shift-1' });
    expect(items.cashInItems).toEqual([
      { category: 'TRANSFER', amount: 5.5, count: 2 },
    ]);
    expect(items.cashOutItems).toEqual([
      { category: 'PATIENT_REFUND', amount: 2.25, count: 3 },
      { category: 'REVERSAL', amount: 1, count: 1 },
    ]);
  });
});
