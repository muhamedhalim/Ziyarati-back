import { CustomersBirthdayIndexOptimize1730192800000 as M } from './1730192800000-CustomersBirthdayIndexOptimize';

describe('CustomersBirthdayIndexOptimize migration', () => {
  it('runs outside a transaction (CONCURRENTLY)', () =>
    expect(new M().transaction).toBe(false));

  it('builds and validates the month/day index BEFORE dropping the doy index', async () => {
    const query = jest.fn().mockResolvedValue([{ indisvalid: true }]);
    await new M().up({ query } as never);
    const sql = query.mock.calls.map(([s]) => s as string);
    expect(sql[0]).toContain(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_customers_tenant_birth_month_day"',
    );
    expect(sql[0]).toContain(
      '(EXTRACT(MONTH FROM "date_of_birth")), (EXTRACT(DAY FROM "date_of_birth"))',
    );
    expect(sql[1]).toContain('indisvalid');
    expect(sql[2]).toBe(
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_customers_tenant_birthday"',
    );
  });

  it('keeps the old index when the replacement is not valid', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ indisvalid: false }]);
    await expect(new M().up({ query } as never)).rejects.toThrow(/NOT valid/);
    expect(query.mock.calls.some(([s]) => String(s).startsWith('DROP'))).toBe(
      false,
    );
  });

  it('down restores the doy index, then drops the replacement', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await new M().down({ query } as never);
    const sql = query.mock.calls.map(([s]) => s as string);
    expect(sql[0]).toContain(
      `"IDX_customers_tenant_birthday" ON "customers" ("tenantId", (DATE_PART('doy'`,
    );
    expect(sql[1]).toBe(
      'DROP INDEX IF EXISTS "IDX_customers_tenant_birth_month_day"',
    );
  });
});
