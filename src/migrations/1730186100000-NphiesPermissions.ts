import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, task T028 — the `nphies.*` permission catalogue rows and the owner-only grant.
 *
 * Seeds the nine clinic-scoped slugs and the reserved cross-tenant support slug, and grants the
 * nine clinic slugs to the clinic `owner` system role ONLY (RD-01 safe default). The wider role
 * matrix (OD-01: branch manager, receptionist) is the separate migration of task T029. No other
 * clinic role receives any `nphies.*` slug here, and the reserved support slug is granted to no
 * role (it reaches `super_admin` only through the platform wildcard; OD-02).
 *
 * SELF-SUFFICIENT: the base `owner` role is created only by the boot-time seeder, which is not
 * guaranteed to have run before a migrate-first deployment, so this migration seeds the role
 * (guarded) with the exact text of `ROLES` in `rbac.constants.ts`, then asserts its own grants.
 * IDEMPOTENT: every insert is guarded, so a re-run changes nothing.
 * REVERSIBLE: `down()` removes the grants and the permission rows this migration owns. It never
 * removes the `owner` role, which is load-bearing for the whole RBAC system.
 */
export class NphiesPermissions1730186100000 implements MigrationInterface {
  name = 'NphiesPermissions1730186100000';

  /** Clinic-scoped slugs: [slug, name, risk_level]. Mirrors PERMISSIONS and RISK_OVERRIDES. */
  private static readonly CLINIC: ReadonlyArray<
    readonly [string, string, string]
  > = [
    ['nphies.read', 'Read NPHIES records', 'high'],
    ['nphies.eligibility.run', 'Run NPHIES eligibility checks', 'medium'],
    [
      'nphies.authorizations.manage',
      'Manage NPHIES prior authorizations',
      'high',
    ],
    ['nphies.claims.submit', 'Submit NPHIES claims', 'high'],
    ['nphies.claims.cancel', 'Cancel NPHIES claims', 'high'],
    ['nphies.payments.read', 'Read NPHIES payment reconciliations', 'high'],
    [
      'nphies.payments.confirm',
      'Confirm NPHIES payment reconciliations',
      'high',
    ],
    ['nphies.settings.manage', 'Manage NPHIES settings and mappings', 'high'],
    ['nphies.evidence.read', 'Read NPHIES raw exchange evidence', 'critical'],
  ];

  private static readonly SUPPORT_SLUG =
    'platform.support.nphies.read_diagnostics';

  public async up(q: QueryRunner): Promise<void> {
    // ── The base owner role, if the boot seeder has not created it yet (guarded).
    await q.query(
      `INSERT INTO "roles" ("name", "slug", "description", "is_system")
       SELECT 'Clinic Owner', 'owner'::varchar,
              'Owns the clinic (tenant). Runs the business end-to-end.', true
       WHERE NOT EXISTS (
         SELECT 1 FROM "roles" WHERE "slug" = 'owner'::varchar AND "tenantId" IS NULL
       )`,
    );

    // ── The nine clinic slugs (tenant scope) ────────────────────────────
    for (const [slug, name, risk] of NphiesPermissions1730186100000.CLINIC) {
      await q.query(
        `INSERT INTO "permissions" ("name", "slug", "module", "scope", "risk_level")
         VALUES ($1, $2, 'nphies', 'tenant', $3)
         ON CONFLICT (slug) DO NOTHING`,
        [name, slug, risk],
      );
    }

    // ── The reserved cross-tenant slug (platform scope). Granted to no role. ─
    await q.query(
      `INSERT INTO "permissions" ("name", "slug", "module", "scope", "risk_level")
       VALUES ('Read NPHIES diagnostics (reserved; super admin only in v1)', $1,
               'support_diagnostics', 'platform', 'critical')
       ON CONFLICT (slug) DO NOTHING`,
      [NphiesPermissions1730186100000.SUPPORT_SLUG],
    );

    // ── Owner-only grants (existence-checked: the pair has no unique constraint) ──
    for (const [slug] of NphiesPermissions1730186100000.CLINIC) {
      await q.query(
        `INSERT INTO "role_permissions" ("roleId", "permissionId")
         SELECT r.id, p.id
           FROM "roles" r, "permissions" p
          WHERE r.slug = 'owner' AND r."tenantId" IS NULL
            AND p.slug = $1
            AND NOT EXISTS (
              SELECT 1 FROM "role_permissions" rp
               WHERE rp."roleId" = r.id AND rp."permissionId" = p.id
            )`,
        [slug],
      );
    }

    // ── Self-assertion 1: every expected owner grant exists ─────────────
    const [missing] = await q.query(
      `SELECT COUNT(*)::int AS c
         FROM unnest($1::text[]) AS expected(perm_slug)
        WHERE NOT EXISTS (
          SELECT 1 FROM role_permissions rp
          JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
          JOIN permissions p ON p.id = rp."permissionId"
          WHERE r.slug = 'owner' AND p.slug = expected.perm_slug
        )`,
      [NphiesPermissions1730186100000.CLINIC.map(([slug]) => slug)],
    );
    if (Number(missing?.c) > 0) {
      throw new Error(
        `NphiesPermissions: ${missing.c} expected owner grant(s) are still missing after the ` +
          'insert loop — investigate before considering this migration applied.',
      );
    }

    // ── Self-assertion 2: no other role holds an nphies.* slug, and no role holds the
    // reserved support slug (RD-01, OD-02). A pre-existing stray grant fails loudly. ─────────
    const [stray] = await q.query(
      `SELECT COUNT(*)::int AS c
         FROM role_permissions rp
         JOIN roles r ON r.id = rp."roleId"
         JOIN permissions p ON p.id = rp."permissionId"
        WHERE (p.slug LIKE 'nphies.%' AND NOT (r.slug = 'owner' AND r."tenantId" IS NULL))
           OR p.slug = $1`,
      [NphiesPermissions1730186100000.SUPPORT_SLUG],
    );
    if (Number(stray?.c) > 0) {
      throw new Error(
        `NphiesPermissions: ${stray.c} unexpected grant(s) of an nphies.* slug to a role other ` +
          'than the clinic owner (or of the reserved support slug). Only the owner holds them here.',
      );
    }
  }

  /** Removes the grants and the permission rows this migration owns. Never removes a role. */
  public async down(q: QueryRunner): Promise<void> {
    const slugs = [
      ...NphiesPermissions1730186100000.CLINIC.map(([slug]) => slug),
      NphiesPermissions1730186100000.SUPPORT_SLUG,
    ];
    await q.query(
      `DELETE FROM "role_permissions" rp
        USING "permissions" p
        WHERE rp."permissionId" = p.id AND p.slug = ANY($1::text[])`,
      [slugs],
    );
    await q.query(`DELETE FROM "permissions" WHERE slug = ANY($1::text[])`, [
      slugs,
    ]);
  }
}
