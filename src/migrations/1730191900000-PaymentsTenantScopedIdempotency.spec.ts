import { PaymentsTenantScopedIdempotency1730191900000 as M } from './1730191900000-PaymentsTenantScopedIdempotency';

type Guard = { index_name: string; constraint_name: string | null };

const fakeQ = (opts: { valid?: boolean; guards?: Guard[]; dupes?: number } = {}) => {
  const query = jest.fn(async (sql: string) => {
    if (sql.includes('indisvalid')) return [{ indisvalid: opts.valid ?? true }];
    if (sql.includes('indnkeyatts')) return opts.guards ?? [];
    if (sql.includes('HAVING count(*) > 1')) return [{ n: opts.dupes ?? 0 }];
    return [];
  });
  return { q: { query } as never, sql: () => query.mock.calls.map(([s]) => s as string) };
};

const LEGACY: Guard = { index_name: 'UQ_59dcef70bd19850783c84f840e5', constraint_name: 'UQ_59dcef70bd19850783c84f840e5' };

describe('PaymentsTenantScopedIdempotency migration (indexing audit T-07)', () => {
  it('runs outside a transaction (CONCURRENTLY)', () => {
    expect(new M().transaction).toBe(false);
  });

  it('creates the tenant-scoped unique FIRST, then drops the global unique found in the catalog', async () => {
    const { q, sql } = fakeQ({ guards: [LEGACY] });
    await new M().up(q);
    const s = sql();
    const create = s.findIndex((x) => x.includes('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "UQ_payments_tenant_idempotency_key"'));
    const drop = s.findIndex((x) => x === 'ALTER TABLE "payments" DROP CONSTRAINT "UQ_59dcef70bd19850783c84f840e5"');
    expect(create).toBe(0);
    expect(s[create]).toContain('("tenantId", "idempotency_key") WHERE "idempotency_key" IS NOT NULL');
    expect(drop).toBeGreaterThan(create);
    expect(s[drop - 1]).toBe(`SET lock_timeout = '5s'`);
    expect(s[drop + 1]).toBe('RESET lock_timeout');
  });

  it('drops a constraint-less global unique index CONCURRENTLY (production name drift)', async () => {
    const { q, sql } = fakeQ({ guards: [{ index_name: 'payments_idem_legacy', constraint_name: null }] });
    await new M().up(q);
    expect(sql()).toContain('DROP INDEX CONCURRENTLY IF EXISTS "payments_idem_legacy"');
  });

  it('never drops the global unique if the new index is not valid', async () => {
    const { q, sql } = fakeQ({ valid: false, guards: [LEGACY] });
    await expect(new M().up(q)).rejects.toThrow(/NOT valid/);
    expect(sql().some((s) => /DROP/.test(s))).toBe(false);
  });

  it('down refuses, changing nothing, once two clinics share a key', async () => {
    const { q, sql } = fakeQ({ dupes: 2 });
    await expect(new M().down(q)).rejects.toThrow(/2 idempotency key/);
    expect(sql().some((s) => /ALTER|DROP/.test(s))).toBe(false);
  });

  it('down restores the global unique, then drops the tenant-scoped index', async () => {
    const { q, sql } = fakeQ({ dupes: 0, guards: [] });
    await new M().down(q);
    const s = sql();
    expect(s).toContain('ALTER TABLE "payments" ADD CONSTRAINT "UQ_59dcef70bd19850783c84f840e5" UNIQUE ("idempotency_key")');
    expect(s[s.length - 1]).toBe('DROP INDEX IF EXISTS "UQ_payments_tenant_idempotency_key"');
  });
});
