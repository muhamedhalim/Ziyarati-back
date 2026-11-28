import { NphiesPermissionsRoleMatrix1730186200000 } from './1730186200000-NphiesPermissionsRoleMatrix';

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

// 2 role seeds, 5 grants, then the two assertions.
const CLEAN = [...Array(7).fill([]), [{ c: 0 }], [{ c: 0 }]];

describe('NphiesPermissionsRoleMatrix migration (spec 020, T029, OD-01)', () => {
  it('seeds only the two base roles it grants to, guarded', async () => {
    const calls = await run(
      (q) => new NphiesPermissionsRoleMatrix1730186200000().up(q as never),
      CLEAN,
    );
    const seeds = calls.filter((c) =>
      c.statement.includes('INSERT INTO "roles"'),
    );
    expect(seeds.map((c) => (c.params as string[])[1]).sort()).toEqual([
      'branch_manager',
      'receptionist',
    ]);
    for (const s of seeds) expect(s.statement).toContain('WHERE NOT EXISTS');
  });

  it('grants exactly the OD-01 matrix and never the retired manager, doctor or nurse', async () => {
    const calls = await run(
      (q) => new NphiesPermissionsRoleMatrix1730186200000().up(q as never),
      CLEAN,
    );
    const pairs = calls
      .filter((c) => c.statement.includes('INSERT INTO "role_permissions"'))
      .map((c) => (c.params as string[]).join(' '))
      .sort();
    expect(pairs).toEqual(
      [
        'branch_manager nphies.authorizations.manage',
        'branch_manager nphies.claims.submit',
        'branch_manager nphies.eligibility.run',
        'branch_manager nphies.read',
        'receptionist nphies.eligibility.run',
      ].sort(),
    );
    for (const c of calls) {
      expect(c.statement).not.toContain("'manager'");
      expect(c.statement).not.toContain("'doctor'");
    }
  });

  it('aborts if a grant is missing or the grants exceed the matrix', async () => {
    await expect(
      run(
        (q) => new NphiesPermissionsRoleMatrix1730186200000().up(q as never),
        [...Array(7).fill([]), [{ c: 1 }]],
      ),
    ).rejects.toThrow(/expected grant/);
    await expect(
      run(
        (q) => new NphiesPermissionsRoleMatrix1730186200000().up(q as never),
        [...Array(7).fill([]), [{ c: 0 }], [{ c: 1 }]],
      ),
    ).rejects.toThrow(/exceed the OD-01 matrix/);
  });

  it('down removes exactly the five grants and nothing else', async () => {
    const calls = await run((q) =>
      new NphiesPermissionsRoleMatrix1730186200000().down(q as never),
    );
    expect(calls).toHaveLength(5);
    for (const c of calls) {
      expect(c.statement).toContain('DELETE FROM "role_permissions"');
    }
  });
});
