import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, task T029 — the owner's role matrix (decision OD-01) as database grants.
 *
 *   branch_manager : nphies.read, nphies.eligibility.run, nphies.authorizations.manage,
 *                    nphies.claims.submit  (operational only; narrowed to the assigned branches
 *                    by the existing branch restriction, `isBranchRestricted`)
 *   receptionist   : nphies.eligibility.run  (eligibility only; RD-13 lets it read its own result)
 *   owner          : keeps all nine (granted by NphiesPermissions1730186100000)
 *   every other role (doctor, nurse, the retired `manager`, support, sales, customer, AI bot):
 *                    nothing. Every pair not listed is denied by default.
 *
 * No role is created or restored here beyond the guarded seed of the two base roles it grants to
 * (their text matches `ROLES` exactly). The retired `manager` role is not touched.
 * SELF-SUFFICIENT, IDEMPOTENT, REVERSIBLE: `down()` removes exactly the grants this migration adds.
 */
export class NphiesPermissionsRoleMatrix1730186200000 implements MigrationInterface {
  name = 'NphiesPermissionsRoleMatrix1730186200000';

  private static readonly ROLES: ReadonlyArray<
    readonly [slug: string, name: string, description: string]
  > = [
    [
      'branch_manager',
      'Branch Manager',
      'Runs one branch. Sees and manages only the branch(es) they are assigned to — appointments, queue, schedules, patients and the branch activity log. No clinic finances, billing, settings or staff provisioning.',
    ],
    [
      'receptionist',
      'Receptionist',
      'Front desk. Handles bookings, customers and WhatsApp replies.',
    ],
  ];

  /** [role slug, permission slug]. This list IS the OD-01 matrix for the two roles. */
  private static readonly GRANTS: ReadonlyArray<readonly [string, string]> = [
    ['branch_manager', 'nphies.read'],
    ['branch_manager', 'nphies.eligibility.run'],
    ['branch_manager', 'nphies.authorizations.manage'],
    ['branch_manager', 'nphies.claims.submit'],
    ['receptionist', 'nphies.eligibility.run'],
  ];

  public async up(q: QueryRunner): Promise<void> {
    const M = NphiesPermissionsRoleMatrix1730186200000;

    for (const [slug, name, description] of M.ROLES) {
      await q.query(
        `INSERT INTO "roles" ("name", "slug", "description", "is_system")
         SELECT $1, $2::varchar, $3, true
         WHERE NOT EXISTS (
           SELECT 1 FROM "roles" WHERE "slug" = $2::varchar AND "tenantId" IS NULL
         )`,
        [name, slug, description],
      );
    }

    for (const [roleSlug, permSlug] of M.GRANTS) {
      await q.query(
        `INSERT INTO "role_permissions" ("roleId", "permissionId")
         SELECT r.id, p.id
           FROM "roles" r, "permissions" p
          WHERE r.slug = $1 AND r."tenantId" IS NULL
            AND p.slug = $2
            AND NOT EXISTS (
              SELECT 1 FROM "role_permissions" rp
               WHERE rp."roleId" = r.id AND rp."permissionId" = p.id
            )`,
        [roleSlug, permSlug],
      );
    }

    // ── Self-assertion 1: every OD-01 grant exists (the permission rows come from T028). ──
    const [missing] = await q.query(
      `SELECT COUNT(*)::int AS c
         FROM unnest($1::text[], $2::text[]) AS expected(role_slug, perm_slug)
        WHERE NOT EXISTS (
          SELECT 1 FROM role_permissions rp
          JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
          JOIN permissions p ON p.id = rp."permissionId"
          WHERE r.slug = expected.role_slug AND p.slug = expected.perm_slug
        )`,
      [M.GRANTS.map(([r]) => r), M.GRANTS.map(([, p]) => p)],
    );
    if (Number(missing?.c) > 0) {
      throw new Error(
        `NphiesPermissionsRoleMatrix: ${missing.c} expected grant(s) are missing — run the ` +
          'NphiesPermissions migration first and investigate before considering this applied.',
      );
    }

    // ── Self-assertion 2: the grants equal OD-01 EXACTLY. Any other role/slug pair that holds an
    // nphies.* slug (other than the owner's nine) is a deviation and fails loudly. ─────────────
    const [extra] = await q.query(
      `SELECT COUNT(*)::int AS c
         FROM role_permissions rp
         JOIN roles r ON r.id = rp."roleId"
         JOIN permissions p ON p.id = rp."permissionId"
        WHERE (p.slug LIKE 'nphies.%' OR p.slug = 'platform.support.nphies.read_diagnostics')
          AND NOT (r.slug = 'owner' AND r."tenantId" IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM unnest($1::text[], $2::text[]) AS e(role_slug, perm_slug)
             WHERE e.role_slug = r.slug AND e.perm_slug = p.slug AND r."tenantId" IS NULL
          )`,
      [M.GRANTS.map(([r]) => r), M.GRANTS.map(([, p]) => p)],
    );
    if (Number(extra?.c) > 0) {
      throw new Error(
        `NphiesPermissionsRoleMatrix: ${extra.c} grant(s) of an nphies.* slug exceed the OD-01 matrix. ` +
          'Every pair not listed there is denied by default.',
      );
    }
  }

  /** Removes exactly the grants this migration added. Roles and permission rows stay. */
  public async down(q: QueryRunner): Promise<void> {
    for (const [
      roleSlug,
      permSlug,
    ] of NphiesPermissionsRoleMatrix1730186200000.GRANTS) {
      await q.query(
        `DELETE FROM "role_permissions" rp
          USING "roles" r, "permissions" p
          WHERE rp."roleId" = r.id AND rp."permissionId" = p.id
            AND r.slug = $1 AND r."tenantId" IS NULL AND p.slug = $2`,
        [roleSlug, permSlug],
      );
    }
  }
}
