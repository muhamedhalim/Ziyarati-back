import {
  TENANT_READ_PATH_INDEXES,
  TenantReadPathIndexes1730191600000,
} from './1730191600000-TenantReadPathIndexes';

const sqlOf = async (run: (q: { query: jest.Mock }) => Promise<void>) => {
  const query = jest.fn().mockResolvedValue([{ indisvalid: true }]);
  await run({ query } as never);
  return query.mock.calls.map(([statement]) => statement as string);
};

describe('TenantReadPathIndexes migration (indexing audit P1-B, M-01..M-04)', () => {
  it('runs with transaction = false (CONCURRENTLY cannot run inside one)', () => {
    expect(new TenantReadPathIndexes1730191600000().transaction).toBe(false);
  });

  it('builds exactly the four audited indexes with the audited key order', async () => {
    const statements = await sqlOf((q) =>
      new TenantReadPathIndexes1730191600000().up(q as never),
    );
    const creates = statements.filter((s) => s.includes('CREATE INDEX'));
    expect(creates).toEqual([
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_appointment_history_appointment_created" ON "appointment_history" ("appointmentId", "created_at")',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_appointment_notes_appointment_created" ON "appointment_notes" ("appointmentId", "created_at")',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_customer_files_tenant_customer_created" ON "customer_files" ("tenantId", "customerId", "created_at")',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_ai_conversations_tenant_created" ON "ai_conversations" ("tenantId", "created_at")',
    ]);
  });

  it('is additive only: no UNIQUE, no partial predicate, never drops or alters anything', async () => {
    const statements = await sqlOf((q) =>
      new TenantReadPathIndexes1730191600000().up(q as never),
    );
    const joined = statements.join('\n');
    expect(joined).not.toMatch(/UNIQUE|WHERE "|DROP|ALTER/);
  });

  it('verifies validity after every build', async () => {
    const statements = await sqlOf((q) =>
      new TenantReadPathIndexes1730191600000().up(q as never),
    );
    const checks = statements.filter((s) => s.includes('indisvalid'));
    expect(checks).toHaveLength(TENANT_READ_PATH_INDEXES.length);
  });

  it('throws if a CONCURRENTLY build did not validate', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce(undefined) // CREATE INDEX (appointment_history)
      .mockResolvedValueOnce([{ indisvalid: false }]);
    await expect(
      new TenantReadPathIndexes1730191600000().up({ query } as never),
    ).rejects.toThrow(/NOT valid/);
  });

  it('down drops all four in reverse order, without CONCURRENTLY (revert runs inside a transaction)', async () => {
    const statements = await sqlOf((q) =>
      new TenantReadPathIndexes1730191600000().down(q as never),
    );
    expect(statements).toEqual(
      [...TENANT_READ_PATH_INDEXES]
        .reverse()
        .map((i) => `DROP INDEX IF EXISTS "${i.name}"`),
    );
  });
});
