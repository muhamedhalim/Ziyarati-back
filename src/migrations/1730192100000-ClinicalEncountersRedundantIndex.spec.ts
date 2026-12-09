import { ClinicalEncountersRedundantIndex1730192100000 as M } from './1730192100000-ClinicalEncountersRedundantIndex';

const fakeQ = (ok: boolean | null) => {
  const query = jest.fn(async (sql: string) => (sql.includes('pg_index') ? (ok === null ? [] : [{ ok }]) : []));
  return { q: { query } as never, sql: () => query.mock.calls.map(([s]) => s as string) };
};

describe('ClinicalEncountersRedundantIndex migration (indexing audit R-08)', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('runs outside a transaction (CONCURRENTLY)', () => expect(new M().transaction).toBe(false));

  it('drops the non-unique twin when the partial unique is present and valid', async () => {
    const { q, sql } = fakeQ(true);
    await new M().up(q);
    expect(sql()[1]).toBe('DROP INDEX CONCURRENTLY IF EXISTS "IDX_clinical_encounters_appointment"');
  });

  it.each([[false], [null]])('keeps it when the unique survivor is invalid or missing (%s)', async (ok) => {
    const { q, sql } = fakeQ(ok);
    await new M().up(q);
    expect(sql().some((s) => s.startsWith('DROP'))).toBe(false);
  });

  it('down restores the index', async () => {
    const { q, sql } = fakeQ(true);
    await new M().down(q);
    expect(sql()).toEqual([
      'CREATE INDEX IF NOT EXISTS "IDX_clinical_encounters_appointment" ON "clinical_encounters" ("tenantId", "appointmentId")',
    ]);
  });
});
