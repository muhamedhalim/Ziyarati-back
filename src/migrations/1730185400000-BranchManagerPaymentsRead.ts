import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Financial Management — slice 2 (spec 018, OD-10, task T044): the Branch
 * manager gets `payments.read`, so the Payments page lists the payments,
 * refunds and transactions of THEIR branch(es).
 *
 * Why this is a separate, LATER migration: `payments.read` opens the payment
 * lists, and those were not branch-scoped before slice 1 (R15, T013). Granting it
 * earlier would have shown a branch manager every branch's money. The code that
 * scopes them — `GET /payments`, `/refunds`, `/transactions` by branch, payment
 * links and the merchant account hidden from branch-restricted callers,
 * settlements empty — ships BEFORE this grant (slice-1 release plus the
 * T044-precondition change in this slice). The slice-2 release task re-runs the
 * branch-scope e2e before applying it.
 *
 * Only an EXISTING permission is granted, to the system `branch_manager` role.
 * The role row is guard-inserted (a migrate-before-first-boot database,
 * SEED_ON_STARTUP=false, still ends up with the grant), the text matching
 * `rbac.constants.ts` so a later seeder run finds nothing to reconcile.
 * Idempotent. `down()` removes ONLY that one grant — never the permission, never
 * the role, never another role's grant.
 */
export class BranchManagerPaymentsRead1730185400000 implements MigrationInterface {
  name = 'BranchManagerPaymentsRead1730185400000';

  private static readonly SLUG = 'payments.read';
  private static readonly ROLE = 'branch_manager';

  public async up(q: QueryRunner): Promise<void> {
    const { SLUG, ROLE } = BranchManagerPaymentsRead1730185400000;

    await q.query(
      `INSERT INTO "roles" ("name", "slug", "description", "is_system")
       SELECT $1, $2::varchar, $3, true
       WHERE NOT EXISTS (
         SELECT 1 FROM "roles" WHERE "slug" = $2::varchar AND "tenantId" IS NULL
       )`,
      [
        'Branch Manager',
        ROLE,
        'Runs one branch. Sees and manages only the branch(es) they are assigned to — appointments, queue, schedules, patients and the branch activity log. No clinic finances, billing, settings or staff provisioning.',
      ],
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
      [ROLE, SLUG],
    );

    // `payments.read` is created by the baseline seed. If a database was migrated
    // before it ever booted, the grant above silently matches nothing — say so.
    const [granted] = (await q.query(
      `SELECT COUNT(*)::int AS c
         FROM "role_permissions" rp
         JOIN "roles" r ON r.id = rp."roleId" AND r."tenantId" IS NULL
         JOIN "permissions" p ON p.id = rp."permissionId"
        WHERE r.slug = $1 AND p.slug = $2`,
      [ROLE, SLUG],
    )) as Array<{ c: number }>;
    if (granted.c !== 1) {
      const [known] = (await q.query(
        `SELECT COUNT(*)::int AS c FROM "permissions" WHERE slug = $1`,
        [SLUG],
      )) as Array<{ c: number }>;
      if (known.c === 0) {
        // The permission catalogue has not been seeded yet: the first boot's
        // seeder grants it from ROLE_PERMISSIONS, so there is nothing to do.
        return;
      }
      throw new Error(
        `BranchManagerPaymentsRead: the ${ROLE} → ${SLUG} grant was not written`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    const { SLUG, ROLE } = BranchManagerPaymentsRead1730185400000;
    await q.query(
      `DELETE FROM "role_permissions" rp
        USING "roles" r, "permissions" p
        WHERE rp."roleId" = r.id AND r."tenantId" IS NULL AND r.slug = $1
          AND rp."permissionId" = p.id AND p.slug = $2`,
      [ROLE, SLUG],
    );
  }
}
