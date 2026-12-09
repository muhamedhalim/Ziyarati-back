import {
  AVAILABILITY_PATH_INDEXES,
  AvailabilityPathIndexes1730191800000 as M,
} from './1730191800000-AvailabilityPathIndexes';

const sqlOf = async (fn: (q: never) => Promise<void>) => {
  const query = jest.fn().mockResolvedValue([{ indisvalid: true }]);
  await fn({ query } as never);
  return query.mock.calls.map(([s]) => s as string);
};

describe('AvailabilityPathIndexes migration (indexing audit M-05, M-06, M-08)', () => {
  it('runs outside a transaction (CONCURRENTLY)', () => {
    expect(new M().transaction).toBe(false);
  });

  it('builds the three audited indexes, each validated', async () => {
    const sql = await sqlOf((q) => new M().up(q));
    expect(sql.filter((s) => s.startsWith('CREATE'))).toEqual([
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_staff_time_off_staff_start" ON "staff_time_off" ("staffId", "start_date")',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_blocked_slots_tenant_end" ON "blocked_slots" ("tenantId", "end_time")',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_appointments_slot" ON "appointments" ("slot_id") WHERE "slot_id" IS NOT NULL',
    ]);
    expect(sql.filter((s) => s.includes('indisvalid'))).toHaveLength(3);
    expect(sql.join('\n')).not.toMatch(/UNIQUE|DROP|ALTER/);
  });

  it('throws if a build is not valid', async () => {
    const query = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ indisvalid: false }]);
    await expect(new M().up({ query } as never)).rejects.toThrow(/NOT valid/);
  });

  it('down drops all three in reverse order', async () => {
    const sql = await sqlOf((q) => new M().down(q));
    expect(sql).toEqual(
      [...AVAILABILITY_PATH_INDEXES].reverse().map((i) => `DROP INDEX IF EXISTS "${i.name}"`),
    );
  });
});
