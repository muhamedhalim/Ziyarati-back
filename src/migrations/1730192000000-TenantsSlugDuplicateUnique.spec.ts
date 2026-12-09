import { TenantsSlugDuplicateUnique1730192000000 as M } from './1730192000000-TenantsSlugDuplicateUnique';

const fakeQ = (guard: boolean) => {
  const query = jest.fn(async (sql: string) =>
    sql.includes('pg_constraint') ? (guard ? [{ name: 'UQ_2310ecc5cb8be427097154b18fc' }] : []) : [],
  );
  return { q: { query } as never, sql: () => query.mock.calls.map(([s]) => s as string) };
};

describe('TenantsSlugDuplicateUnique migration (indexing audit R-02)', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('runs outside a transaction (CONCURRENTLY)', () => expect(new M().transaction).toBe(false));

  it('drops the duplicate unique index only when the UNIQUE constraint survives', async () => {
    const { q, sql } = fakeQ(true);
    await new M().up(q);
    expect(sql()[1]).toBe('DROP INDEX CONCURRENTLY IF EXISTS "IDX_2310ecc5cb8be427097154b18f"');
  });

  it('keeps the index (slug stays unique) when no other constraint guards slug', async () => {
    const { q, sql } = fakeQ(false);
    await new M().up(q);
    expect(sql().some((s) => s.startsWith('DROP'))).toBe(false);
    expect(console.warn).toHaveBeenCalled();
  });

  it('down restores the unique index', async () => {
    const { q, sql } = fakeQ(true);
    await new M().down(q);
    expect(sql()).toEqual(['CREATE UNIQUE INDEX IF NOT EXISTS "IDX_2310ecc5cb8be427097154b18f" ON "tenants" ("slug")']);
  });
});
