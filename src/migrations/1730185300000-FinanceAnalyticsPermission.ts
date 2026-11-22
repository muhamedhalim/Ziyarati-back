import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Financial Management — slice 2 (spec 018, R14, task T021): the
 * `finance.analytics.read` permission that opens the Financial tab of
 * `/app/analytics` and its `GET /analytics/finance/*` routes.
 *
 * Granted to `owner`, `manager` and `branch_manager` (the spec's role matrix;
 * a branch manager only ever sees the figures of their own branches — the
 * service forces the scope, it is not a UI courtesy). Roles and the permission
 * row are seeded with guarded inserts so a migrate-before-first-boot database
 * (SEED_ON_STARTUP=false) still ends up with the grants; the text matches
 * `rbac.constants.ts` so a later seeder run finds nothing to reconcile
 * (pattern of `VisitCounterPayments1730160500000`).
 *
 * Ships in the SAME release as the Financial tab (T033): a grant seeded before
 * its UI would show nothing useful. Idempotent. `down()` strips the grants and
 * retires the permission row; it never touches roles.
 */
export class FinanceAnalyticsPermission1730185300000
  implements MigrationInterface
{
  name = 'FinanceAnalyticsPermission1730185300000';

  private static readonly SLUG = 'finance.analytics.read';

  private static readonly ROLES: ReadonlyArray<{
    slug: string;
    name: string;
    description: string;
  }> = [
    {
      slug: 'owner',
      name: 'Clinic Owner',
      description: 'Owns the clinic (tenant). Runs the business end-to-end.',
    },
    {
      slug: 'manager',
      name: 'Operations Manager',
      description:
        'Supervises staff, appointments and customers for the clinic.',
    },
    {
      slug: 'branch_manager',
      name: 'Branch Manager',
      description:
        'Runs one branch. Sees and manages only the branch(es) they are assigned to — appointments, queue, schedules, patients and the branch activity log. No clinic finances, billing, settings or staff provisioning.',
    },
  ];

  public async up(q: QueryRunner): Promise<void> {
    const { SLUG, ROLES } = FinanceAnalyticsPermission1730185300000;

    await q.query(
      `INSERT INTO "permissions" ("name", "slug", "module", "description", "scope", "risk_level")
       VALUES ($1, $2, 'finance', $3, 'tenant', 'low')
       ON CONFLICT (slug) DO NOTHING`,
      [
        'Read financial analytics',
        SLUG,
        'View the clinic’s financial analytics: sales, discounts, collections, refunds and the other figures of the Financial tab.',
      ],
    );

    for (const role of ROLES) {
      await q.query(
        `INSERT INTO "roles" ("name", "slug", "description", "is_system")
         SELECT $1, $2::varchar, $3, true
         WHERE NOT EXISTS (
           SELECT 1 FROM "roles" WHERE "slug" = $2::varchar AND "tenantId" IS NULL
         )`,
        [role.name, role.slug, role.description],
      );
      await q.query(
        `INSERT INTO "role_permissions" ("roleId", "permissionId")
         SELECT r.id, p.id
           FROM "roles" r, "permissions" p
          WHERE r.slug = $1 AND r."tenantId" IS NULL AND p.slug = $2
            AND NOT EXISTS (
              SELECT 1 FROM "role_permissions" rp
               WHERE rp."roleId" = r.id AND rp."permissionId" = p.id
            )`,
        [role.slug, SLUG],
      );
    }

    const [missing] = (await q.query(
      `SELECT COUNT(*)::int AS c FROM unnest($1::text[]) AS s(slug)
        WHERE NOT EXISTS (
          SELECT 1 FROM "role_permissions" rp
            JOIN "roles" r ON r.id = rp."roleId" AND r."tenantId" IS NULL
            JOIN "permissions" p ON p.id = rp."permissionId"
           WHERE r.slug = s.slug AND p.slug = $2
        )`,
      [ROLES.map((r) => r.slug), SLUG],
    )) as Array<{ c: number }>;
    if (missing.c !== 0) {
      throw new Error(
        `FinanceAnalyticsPermission: ${missing.c} grant(s) were not written`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    const { SLUG } = FinanceAnalyticsPermission1730185300000;
    await q.query(
      `DELETE FROM "role_permissions"
        WHERE "permissionId" IN (SELECT id FROM "permissions" WHERE slug = $1)`,
      [SLUG],
    );
    await q.query(`DELETE FROM "permissions" WHERE slug = $1`, [SLUG]);
  }
}
