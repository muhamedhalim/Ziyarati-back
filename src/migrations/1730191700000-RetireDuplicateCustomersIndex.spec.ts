import { RetireDuplicateCustomersIndex1730191700000 as M } from './1730191700000-RetireDuplicateCustomersIndex';

const run = async (fn: (q: never) => Promise<void>, valid = true) => {
  const query = jest.fn(async (sql: string) => (sql.includes('indisvalid') ? [{ indisvalid: valid }] : []));
  let error: unknown;
  await fn({ query } as never).catch((e) => (error = e));
  return { sql: query.mock.calls.map(([s]) => s as string), error };
};

describe('RetireDuplicateCustomersIndex migration (indexing audit R-01)', () => {
  it('runs outside a transaction (CONCURRENTLY)', () => {
    expect(new M().transaction).toBe(false);
  });

  it('ensures and validates the survivor BEFORE dropping the duplicate', async () => {
    const { sql } = await run((q) => new M().up(q));
    expect(sql).toEqual([
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_customers_tenant_created" ON "customers" ("tenantId", "created_at")',
      expect.stringContaining('indisvalid'),
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_customers_tenant_created"',
    ]);
  });

  it('keeps the duplicate when the survivor is not valid', async () => {
    const { sql, error } = await run((q) => new M().up(q), false);
    expect(String(error)).toMatch(/NOT valid/);
    expect(sql.some((s) => s.startsWith('DROP'))).toBe(false);
  });

  it('down restores the duplicate (plain CREATE: revert runs in a transaction)', async () => {
    const { sql } = await run((q) => new M().down(q));
    expect(sql).toEqual([
      'CREATE INDEX IF NOT EXISTS "idx_customers_tenant_created" ON "customers" ("tenantId", "created_at")',
    ]);
  });
});
