import { NphiesPermissions1730186100000 } from './1730186100000-NphiesPermissions';

const run = async (
  fn: (q: { query: jest.Mock }) => Promise<void>,
  responses: unknown[] = [],
) => {
  const query = jest.fn();
  for (const r of responses) query.mockResolvedValueOnce(r);
  query.mockResolvedValue([]);
  await fn({ query } as never);
  return query.mock.calls.map(([statement, params]) => ({
    statement: statement as string,
    params: params as unknown[] | undefined,
  }));
};

const NINE = [
  'nphies.read',
  'nphies.eligibility.run',
  'nphies.authorizations.manage',
  'nphies.claims.submit',
  'nphies.claims.cancel',
  'nphies.payments.read',
  'nphies.payments.confirm',
  'nphies.settings.manage',
  'nphies.evidence.read',
];
const SUPPORT = 'platform.support.nphies.read_diagnostics';
// 1 role seed, 9 + 1 permission inserts, 9 grants, then the two assertions.
const CLEAN = [...Array(20).fill([]), [{ c: 0 }], [{ c: 0 }]];

describe('NphiesPermissions migration (spec 020, T028)', () => {
  it('seeds the owner role first, guarded, with the exact ROLES text', async () => {
    const calls = await run(
      (q) => new NphiesPermissions1730186100000().up(q as never),
      CLEAN,
    );
    expect(calls[0].statement).toContain('INSERT INTO "roles"');
    expect(calls[0].statement).toContain('WHERE NOT EXISTS');
    expect(calls[0].statement).toContain("'Clinic Owner'");
  });

  it('seeds the nine clinic slugs and the reserved slug, all idempotent', async () => {
    const calls = await run(
      (q) => new NphiesPermissions1730186100000().up(q as never),
      CLEAN,
    );
    const inserts = calls.filter((c) =>
      c.statement.includes('INSERT INTO "permissions"'),
    );
    expect(inserts).toHaveLength(10);
    for (const c of inserts) expect(c.statement).toContain('ON CONFLICT');
    const slugs = inserts.map((c) =>
      (c.params ?? []).find((p) => typeof p === 'string' && p.includes('.')),
    );
    expect(slugs).toEqual(expect.arrayContaining([...NINE, SUPPORT]));
  });

  it('grants the nine clinic slugs to the owner only and never the support slug', async () => {
    const calls = await run(
      (q) => new NphiesPermissions1730186100000().up(q as never),
      CLEAN,
    );
    const grants = calls.filter((c) =>
      c.statement.includes('INSERT INTO "role_permissions"'),
    );
    expect(grants).toHaveLength(9);
    for (const g of grants) {
      expect(g.statement).toContain("r.slug = 'owner'");
      expect(g.statement).toContain('NOT EXISTS');
    }
    expect(grants.map((g) => (g.params as string[])[0]).sort()).toEqual(
      [...NINE].sort(),
    );
  });

  it('aborts when an expected grant is missing or a stray grant exists', async () => {
    await expect(
      run(
        (q) => new NphiesPermissions1730186100000().up(q as never),
        [...Array(20).fill([]), [{ c: 1 }]],
      ),
    ).rejects.toThrow(/expected owner grant/);
    await expect(
      run(
        (q) => new NphiesPermissions1730186100000().up(q as never),
        [...Array(20).fill([]), [{ c: 0 }], [{ c: 2 }]],
      ),
    ).rejects.toThrow(/unexpected grant/);
  });

  it('down removes only the grants and permission rows it owns, never a role', async () => {
    const calls = await run((q) =>
      new NphiesPermissions1730186100000().down(q as never),
    );
    expect(calls.map((c) => c.statement).join('\n')).not.toContain(
      'DELETE FROM "roles"',
    );
    expect(calls[0].statement).toContain('DELETE FROM "role_permissions"');
    expect(calls[1].statement).toContain('DELETE FROM "permissions"');
    expect((calls[1].params?.[0] as string[]).sort()).toEqual(
      [...NINE, SUPPORT].sort(),
    );
  });
});
