import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 022 (ZiyaraBooking patient portal), task T006 — four new clinic-scoped permission slugs and
 * their system-role grants, mirroring `rbac.constants.ts` (PERMISSIONS + ROLE_PERMISSIONS) so a
 * later seeder run finds nothing to reconcile.
 *
 *   marketplace.listing.manage  owner, manager
 *   marketing.links.manage      owner, manager
 *   marketing.links.read        owner, manager, branch_manager
 *   reviews.report              owner, manager
 *
 * None is in RESERVED_PERMISSION_SLUGS, so an owner may delegate them through a custom role.
 * The roles are not created here: they are seeded at first boot, and on a database that has not
 * booted yet the grant matches nothing and the seeder grants it from ROLE_PERMISSIONS instead
 * (same rule as BranchManagerPaymentsRead1730185400000).
 *
 * IDEMPOTENT (every insert guarded). REVERSIBLE: `down()` removes the grants and the four
 * permission rows this migration owns, never a role.
 */
export class PatientPortalPermissions1730190100000 implements MigrationInterface {
  name = 'PatientPortalPermissions1730190100000';

  /** [slug, name, module, risk_level] — risk follows permission-metadata.ts (reads low, writes medium). */
  static readonly PERMISSIONS: ReadonlyArray<
    readonly [string, string, string, string]
  > = [
    [
      'marketplace.listing.manage',
      'Manage the clinic marketplace listing profile and submit it for review',
      'marketplace',
      'medium',
    ],
    [
      'marketing.links.read',
      'Read campaign tracking links and their report',
      'marketing',
      'low',
    ],
    [
      'marketing.links.manage',
      'Create, edit and deactivate campaign tracking links',
      'marketing',
      'medium',
    ],
    [
      'reviews.report',
      'Report a patient review to platform moderation',
      'reviews',
      'medium',
    ],
  ];

  /** [role slug, permission slug] for system (tenantId NULL) roles. */
  static readonly GRANTS: ReadonlyArray<readonly [string, string]> = [
    ['owner', 'marketplace.listing.manage'],
    ['owner', 'marketing.links.read'],
    ['owner', 'marketing.links.manage'],
    ['owner', 'reviews.report'],
    ['manager', 'marketplace.listing.manage'],
    ['manager', 'marketing.links.read'],
    ['manager', 'marketing.links.manage'],
    ['manager', 'reviews.report'],
    ['branch_manager', 'marketing.links.read'],
  ];

  public async up(q: QueryRunner): Promise<void> {
    for (const [
      slug,
      name,
      module,
      risk,
    ] of PatientPortalPermissions1730190100000.PERMISSIONS) {
      await q.query(
        `INSERT INTO "permissions" ("name", "slug", "module", "scope", "risk_level")
         VALUES ($1, $2, $3, 'tenant', $4)
         ON CONFLICT (slug) DO NOTHING`,
        [name, slug, module, risk],
      );
    }
    for (const [role, slug] of PatientPortalPermissions1730190100000.GRANTS) {
      await q.query(
        `INSERT INTO "role_permissions" ("roleId", "permissionId")
         SELECT r.id, p.id
           FROM "roles" r, "permissions" p
          WHERE r.slug = $1 AND r."tenantId" IS NULL AND p.slug = $2
            AND NOT EXISTS (
              SELECT 1 FROM "role_permissions" rp
               WHERE rp."roleId" = r.id AND rp."permissionId" = p.id
            )`,
        [role, slug],
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    const slugs = PatientPortalPermissions1730190100000.PERMISSIONS.map(
      ([s]) => s,
    );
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
