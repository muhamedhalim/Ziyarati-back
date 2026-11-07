import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * "Mark as paid" — a clinic confirms at the counter that a COMPLETED visit's
 * consultation fee was collected. The money is recorded as an ordinary
 * `payments` row (gateway `counter`), so every existing payment report already
 * sees it; this migration adds only what that needs:
 *
 *  1. `UQ_payments_counter_per_appointment` — at most ONE counter payment per
 *     visit, ever. A double click, a retry, or an owner and a receptionist
 *     pressing the button together can therefore never create a second row.
 *     Partial (counter rows only), so no online payment is affected. Nothing
 *     existing can violate it: no row has gateway `counter` before this ships.
 *  2. `IDX_payments_sales_paid_at` — the Sales reports read collected visit
 *     payments by the instant they were taken.
 *  3. The `appointments.payment.collect` permission, granted to `owner` and
 *     `receptionist` ONLY (not manager, nurse or doctor — a doctor never
 *     confirms payment). Roles and the permission row are seeded with guarded
 *     inserts so a migrate-before-first-boot database (SEED_ON_STARTUP=false)
 *     still ends up with the grants; the text matches `rbac.constants.ts` so a
 *     later seeder run finds nothing to reconcile.
 *
 * Non-destructive and idempotent. `down()` removes the two indexes and fully
 * retires the permission (stripping its grants first); it never touches roles
 * or any payment row.
 */
export class VisitCounterPayments1730160500000 implements MigrationInterface {
  name = 'VisitCounterPayments1730160500000';

  private static readonly SLUG = 'appointments.payment.collect';
  private static readonly GRANTED_TO: ReadonlyArray<{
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
      slug: 'receptionist',
      name: 'Receptionist',
      description:
        'Front desk. Handles bookings, customers and WhatsApp replies.',
    },
  ];

  public async up(q: QueryRunner): Promise<void> {
    const { SLUG, GRANTED_TO } = VisitCounterPayments1730160500000;

    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_payments_counter_per_appointment"
         ON "payments" ("appointmentId")
         WHERE "gateway" = 'counter' AND "deleted_at" IS NULL`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_payments_sales_paid_at"
         ON "payments" ("tenantId", "paid_at")
         WHERE "appointmentId" IS NOT NULL AND "status" IN ('PAID', 'PARTIALLY_REFUNDED')`,
    );

    await q.query(
      `INSERT INTO "permissions" ("name", "slug", "module", "description", "scope", "risk_level")
       VALUES ($1, $2, 'appointments', $3, 'tenant', 'high')
       ON CONFLICT (slug) DO NOTHING`,
      [
        'Mark a completed visit as paid',
        SLUG,
        'Confirm that a completed visit’s consultation fee was collected at the clinic. Records a payment and counts it as a sale.',
      ],
    );

    for (const role of GRANTED_TO) {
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
      `SELECT COUNT(*)::int AS c
         FROM unnest($1::text[]) AS expected(role_slug)
        WHERE NOT EXISTS (
          SELECT 1 FROM role_permissions rp
            JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
            JOIN permissions p ON p.id = rp."permissionId"
           WHERE r.slug = expected.role_slug AND p.slug = $2
        )`,
      [GRANTED_TO.map((r) => r.slug), SLUG],
    )) as [{ c: number }];
    if (Number(missing?.c) > 0) {
      throw new Error(
        `${VisitCounterPayments1730160500000.name}: ${missing.c} expected grant(s) of ${SLUG} are missing after the insert — investigate before considering this migration applied.`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    const { SLUG } = VisitCounterPayments1730160500000;
    await q.query(
      `DELETE FROM "role_permissions" rp USING "permissions" p
        WHERE rp."permissionId" = p.id AND p.slug = $1`,
      [SLUG],
    );
    await q.query(`DELETE FROM "permissions" WHERE "slug" = $1`, [SLUG]);
    await q.query(`DROP INDEX IF EXISTS "public"."IDX_payments_sales_paid_at"`);
    await q.query(
      `DROP INDEX IF EXISTS "public"."UQ_payments_counter_per_appointment"`,
    );
  }
}
