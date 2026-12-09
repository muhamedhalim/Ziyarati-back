import { AiExecutionMetricsTenantCreated1730192200000 as M } from './1730192200000-AiExecutionMetricsTenantCreated';

const fakeQ = (valid: boolean) => {
  const query = jest.fn(async (sql: string) => (sql.includes('indisvalid') ? [{ indisvalid: valid }] : []));
  return { q: { query } as never, sql: () => query.mock.calls.map(([s]) => s as string) };
};

describe('AiExecutionMetricsTenantCreated migration (indexing audit M-09)', () => {
  it('runs outside a transaction (CONCURRENTLY)', () => expect(new M().transaction).toBe(false));

  it('builds and validates the replacement BEFORE dropping IDX_aiexec_tenant', async () => {
    const { q, sql } = fakeQ(true);
    await new M().up(q);
    expect(sql()).toEqual([
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_ai_execution_metrics_tenant_created" ON "ai_execution_metrics" ("tenantId", "created_at")',
      expect.stringContaining('indisvalid'),
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_aiexec_tenant"',
    ]);
  });

  it('keeps IDX_aiexec_tenant when the replacement is not valid', async () => {
    const { q, sql } = fakeQ(false);
    await expect(new M().up(q)).rejects.toThrow(/NOT valid/);
    expect(sql().some((s) => s.startsWith('DROP'))).toBe(false);
  });

  it('down restores the old index, then drops the replacement', async () => {
    const { q, sql } = fakeQ(true);
    await new M().down(q);
    expect(sql()).toEqual([
      'CREATE INDEX IF NOT EXISTS "IDX_aiexec_tenant" ON "ai_execution_metrics" ("tenantId")',
      'DROP INDEX IF EXISTS "IDX_ai_execution_metrics_tenant_created"',
    ]);
  });
});
