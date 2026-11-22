import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Financial Management — slice 7, Month close (spec 018, R12, task T109).
 *
 * The `financial_periods` table already shipped with the foundation migration
 * (it is read by the period lock from slice 1). This slice only seeds the one
 * permission that ships WITH the month-close status bar (CHK162 / R14):
 * `finance.period.close`, granted to the owner. The text and risk level match
 * `rbac.constants.ts` / `permission-metadata.ts`.
 *
 * Idempotent (guarded inserts). `down()` removes the grant and the permission;
 * it never touches `financial_periods` (that table belongs to the foundation).
 */
export class FinancePeriodClose1730185900000 implements MigrationInterface {
  name = 'FinancePeriodClose1730185900000';

  private static readonly PERMISSION = {
    slug: 'finance.period.close',
    name: 'Close and reopen financial months',
    module: 'finance',
    risk: 'high',
    description:
      'Close a finished month so its figures are frozen, and reopen the latest closed month with a reason.',
    roles: ['owner'] as const,
  };

  private static readonly ROLES: Readonly<
    Record<string, { name: string; description: string }>
  > = {
    owner: {
      name: 'Clinic Owner',
      description: 'Owns the clinic (tenant). Runs the business end-to-end.',
    },
  };

  public async up(q: QueryRunner): Promise<void> {
    const permission = FinancePeriodClose1730185900000.PERMISSION;
    await q.query(
      `INSERT INTO "permissions" ("name", "slug", "module", "description", "scope", "risk_level")
       VALUES ($1, $2, $3, $4, 'tenant', $5)
       ON CONFLICT (slug) DO NOTHING`,
      [
        permission.name,
        permission.slug,
        permission.module,
        permission.description,
        permission.risk,
      ],
    );
    for (const slug of permission.roles) {
      const role = FinancePeriodClose1730185900000.ROLES[slug];
      await q.query(
        `INSERT INTO "roles" ("name", "slug", "description", "is_system")
         SELECT $1, $2::varchar, $3, true
         WHERE NOT EXISTS (
           SELECT 1 FROM "roles" WHERE "slug" = $2::varchar AND "tenantId" IS NULL
         )`,
        [role.name, slug, role.description],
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
        [slug, permission.slug],
      );
    }
    const [written] = (await q.query(
      `SELECT COUNT(*)::int AS c
         FROM "role_permissions" rp
         JOIN "roles" r ON r.id = rp."roleId" AND r."tenantId" IS NULL
         JOIN "permissions" p ON p.id = rp."permissionId"
        WHERE p.slug = $1`,
      [permission.slug],
    )) as Array<{ c: number }>;
    if (written.c < permission.roles.length) {
      throw new Error(
        `FinancePeriodClose: ${permission.roles.length - written.c} permission grant(s) were not written`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DELETE FROM "role_permissions"
        WHERE "permissionId" IN (SELECT id FROM "permissions" WHERE slug = $1)`,
      [FinancePeriodClose1730185900000.PERMISSION.slug],
    );
    await q.query(`DELETE FROM "permissions" WHERE slug = $1`, [
      FinancePeriodClose1730185900000.PERMISSION.slug,
    ]);
  }
}
