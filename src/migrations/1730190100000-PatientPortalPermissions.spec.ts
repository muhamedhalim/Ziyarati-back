import { PatientPortalPermissions1730190100000 as M } from './1730190100000-PatientPortalPermissions';
import {
  PERMISSION,
  PERMISSIONS,
  RESERVED_PERMISSION_SLUGS,
  ROLE,
  ROLE_PERMISSIONS,
  type PermissionSlug,
} from '../rbac/rbac.constants';
import { getRisk, getScope } from '../rbac/permission-metadata';

const run = async (fn: (q: { query: jest.Mock }) => Promise<void>) => {
  const query = jest.fn().mockResolvedValue([]);
  await fn({ query } as never);
  return query.mock.calls.map(([statement, params]) => ({
    statement: statement as string,
    params: params as unknown[] | undefined,
  }));
};

const NEW_SLUGS: PermissionSlug[] = [
  PERMISSION.MARKETPLACE_LISTING_MANAGE,
  PERMISSION.MARKETING_LINKS_READ,
  PERMISSION.MARKETING_LINKS_MANAGE,
  PERMISSION.REVIEWS_REPORT,
];

describe('PatientPortalPermissions migration (spec 022, T006)', () => {
  it('seeds exactly the four catalogue slugs with the catalogue name, scope and risk', () => {
    expect(M.PERMISSIONS.map(([slug]) => slug).sort()).toEqual(
      [...NEW_SLUGS].sort(),
    );
    for (const [slug, name, module, risk] of M.PERMISSIONS) {
      const def = PERMISSIONS.find((p) => p.slug === slug);
      expect(def).toEqual({ slug, name, module });
      expect(getRisk(slug as PermissionSlug)).toBe(risk);
      expect(getScope(slug as PermissionSlug)).toBe('tenant');
    }
  });

  it('grants exactly what ROLE_PERMISSIONS grants to owner, manager and branch_manager', () => {
    for (const role of [ROLE.OWNER, ROLE.MANAGER, ROLE.BRANCH_MANAGER]) {
      const fromConstants = (ROLE_PERMISSIONS[role] as PermissionSlug[])
        .filter((s) => NEW_SLUGS.includes(s))
        .sort();
      const fromMigration = M.GRANTS.filter(([r]) => r === role)
        .map(([, s]) => s)
        .sort();
      expect(fromMigration).toEqual(fromConstants);
    }
  });

  it('grants none of them to receptionist, doctor or nurse', () => {
    for (const role of [ROLE.RECEPTIONIST, ROLE.DOCTOR, ROLE.NURSE]) {
      const held = ROLE_PERMISSIONS[role] as PermissionSlug[];
      expect(held.filter((s) => NEW_SLUGS.includes(s))).toEqual([]);
    }
  });

  it('keeps them delegable (not reserved)', () => {
    for (const s of NEW_SLUGS)
      expect(RESERVED_PERMISSION_SLUGS.has(s)).toBe(false);
  });

  it('up() is idempotent: every insert is guarded', async () => {
    const calls = await run((q) => new M().up(q as never));
    expect(calls).toHaveLength(M.PERMISSIONS.length + M.GRANTS.length);
    for (const c of calls) {
      expect(
        c.statement.includes('ON CONFLICT (slug) DO NOTHING') ||
          c.statement.includes('NOT EXISTS'),
      ).toBe(true);
    }
  });

  it('down() removes only its own grants and permission rows, never a role', async () => {
    const calls = await run((q) => new M().down(q as never));
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.statement).not.toMatch(/DELETE FROM "roles"/);
      expect(c.params?.[0]).toEqual(M.PERMISSIONS.map(([s]) => s));
    }
  });
});
