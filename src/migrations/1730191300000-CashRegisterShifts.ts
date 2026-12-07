import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cash register shifts (front-desk cash drawer lifecycle). Extends the treasury
 * (spec 018) rather than adding a parallel money model: a shift is a session on an
 * existing branch CASH_BOX, and the cash it saw is the set of `treasury_movements`
 * stamped with its id at insert time.
 *
 * Tables / columns:
 *  - `cash_register_shifts` — one row per shift: OPEN → CLOSED. The opening count
 *    (and the ledger balance at that moment) is fixed when the shift opens; the
 *    closing count, the server-computed expected amount and the difference are
 *    written once when it closes. Guarded by:
 *      · `UQ_cash_register_shifts_open_account` — at most ONE open shift per cash box;
 *      · `UQ_cash_register_shifts_open_user`    — at most ONE open shift per staff member;
 *      · CHECKs on amounts, the OPEN/CLOSED shape and `difference = counted − expected`;
 *      · `cash_register_shifts_guard` trigger — no DELETE; the opening fields never change;
 *        a CLOSED shift never changes.
 *  - `treasury_movements."shiftId"` — the open shift of the cash box when the movement
 *    was written. `treasury_movements_shift_guard` (BEFORE INSERT) refuses a movement
 *    that points at a shift which is not OPEN, belongs to another clinic or another
 *    cash box: cash can never be recorded against a closed shift.
 *
 * Permissions (guarded inserts, text matches `rbac.constants.ts`):
 *  - `cash_shift.operate` — open / close one's OWN shift (owner, manager, branch manager, receptionist);
 *  - `cash_shift.read`    — view shift reports and history in scope (owner, manager, branch manager);
 *  - `cash_shift.manage`  — close another staff member's shift (owner, manager).
 * Receptionist payment access (read-only + refunds, no amount/settings management):
 *  - `payments.read`, `invoices.read`, `refunds.manage` → receptionist.
 * System roles and the pre-existing permission slugs are seeded here when absent, so
 * the grants are not silently skipped on a migrate-before-first-boot database.
 *
 * Idempotent. `down()` refuses once a shift exists unless `FINANCE_MIGRATION_FORCE_DOWN=true`.
 */
export class CashRegisterShifts1730191300000 implements MigrationInterface {
  name = 'CashRegisterShifts1730191300000';

  private static readonly NEW_PERMISSIONS = [
    {
      slug: 'cash_shift.operate',
      name: 'Open and close own cash register shift',
      module: 'treasury',
      risk: 'medium',
      description:
        'Open a cash register shift on a branch cash box with the counted opening balance, and close your own shift with the counted closing balance.',
      roles: ['owner', 'manager', 'branch_manager', 'receptionist'],
    },
    {
      slug: 'cash_shift.read',
      name: 'View cash register shifts',
      module: 'treasury',
      risk: 'low',
      description:
        'See open and past cash register shifts in scope: who opened them, opening and closing counts, expected balance and variance, and the cash movements of each shift.',
      roles: ['owner', 'manager', 'branch_manager'],
    },
    {
      slug: 'cash_shift.manage',
      name: "Close other staff members' cash register shifts",
      module: 'treasury',
      risk: 'high',
      description:
        'Close a cash register shift opened by another staff member (for example when they left without closing it).',
      roles: ['owner', 'manager'],
    },
  ] as const;

  /** Pre-existing permission slugs granted to the receptionist here (seeded only when absent). */
  private static readonly RECEPTIONIST_GRANTS = [
    { slug: 'payments.read', name: 'Read payments', module: 'payments' },
    { slug: 'invoices.read', name: 'Read invoices', module: 'payments' },
    { slug: 'refunds.manage', name: 'Manage refunds', module: 'payments' },
  ] as const;

  private static readonly ROLES: Readonly<
    Record<string, { name: string; description: string }>
  > = {
    owner: {
      name: 'Clinic Owner',
      description: 'Owns the clinic (tenant). Runs the business end-to-end.',
    },
    manager: {
      name: 'Operations Manager',
      description:
        'Supervises staff, appointments and customers for the clinic.',
    },
    branch_manager: {
      name: 'Branch Manager',
      description:
        'Runs one branch. Sees and manages only the branch(es) they are assigned to — appointments, queue, schedules, patients and the branch activity log. No clinic finances, billing, settings or staff provisioning.',
    },
    receptionist: {
      name: 'Receptionist',
      description:
        'Front desk. Handles bookings, customers and WhatsApp replies.',
    },
  };

  public async up(q: QueryRunner): Promise<void> {
    // ── 1. cash_register_shifts ───────────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "cash_register_shifts" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "branchId" uuid NOT NULL,
        "accountId" uuid NOT NULL,
        "status" varchar(8) NOT NULL DEFAULT 'OPEN',
        "opened_by_user_id" uuid NOT NULL,
        "opened_at" timestamptz NOT NULL DEFAULT now(),
        "opening_amount" numeric(14,2) NOT NULL,
        "system_balance_at_open" numeric(14,2) NOT NULL,
        "opening_note" text NULL,
        "closed_by_user_id" uuid NULL,
        "closed_at" timestamptz NULL,
        "cash_in" numeric(14,2) NULL,
        "cash_out" numeric(14,2) NULL,
        "expected_amount" numeric(14,2) NULL,
        "counted_amount" numeric(14,2) NULL,
        "difference" numeric(14,2) NULL,
        "closing_note" text NULL,
        "closed_on_behalf" boolean NOT NULL DEFAULT false,
        "open_idempotency_key" varchar(120) NOT NULL,
        "close_idempotency_key" varchar(120) NULL,
        "version" integer NOT NULL DEFAULT 1,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cash_register_shifts" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_cash_register_shifts_status" CHECK ("status" IN ('OPEN','CLOSED')),
        CONSTRAINT "CHK_cash_register_shifts_opening" CHECK ("opening_amount" >= 0),
        CONSTRAINT "CHK_cash_register_shifts_counted" CHECK ("counted_amount" IS NULL OR "counted_amount" >= 0),
        CONSTRAINT "CHK_cash_register_shifts_shape" CHECK (
          ("status" = 'OPEN' AND "closed_at" IS NULL AND "closed_by_user_id" IS NULL
             AND "counted_amount" IS NULL AND "expected_amount" IS NULL AND "difference" IS NULL
             AND "cash_in" IS NULL AND "cash_out" IS NULL AND "close_idempotency_key" IS NULL)
          OR
          ("status" = 'CLOSED' AND "closed_at" IS NOT NULL AND "closed_by_user_id" IS NOT NULL
             AND "counted_amount" IS NOT NULL AND "expected_amount" IS NOT NULL AND "difference" IS NOT NULL
             AND "cash_in" IS NOT NULL AND "cash_out" IS NOT NULL AND "close_idempotency_key" IS NOT NULL
             AND "closed_at" >= "opened_at")
        ),
        CONSTRAINT "CHK_cash_register_shifts_expected" CHECK (
          "expected_amount" IS NULL OR "expected_amount" = "opening_amount" + "cash_in" - "cash_out"
        ),
        CONSTRAINT "CHK_cash_register_shifts_difference" CHECK (
          "difference" IS NULL OR "difference" = "counted_amount" - "expected_amount"
        ),
        CONSTRAINT "FK_cash_register_shifts_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_cash_register_shifts_branch" FOREIGN KEY ("branchId")
          REFERENCES "branches"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_cash_register_shifts_account" FOREIGN KEY ("accountId")
          REFERENCES "treasury_accounts"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_cash_register_shifts_opened_by" FOREIGN KEY ("opened_by_user_id")
          REFERENCES "users"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_cash_register_shifts_closed_by" FOREIGN KEY ("closed_by_user_id")
          REFERENCES "users"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_cash_register_shifts_open_account"
        ON "cash_register_shifts" ("tenantId", "accountId") WHERE "status" = 'OPEN'
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_cash_register_shifts_open_user"
        ON "cash_register_shifts" ("tenantId", "opened_by_user_id") WHERE "status" = 'OPEN'
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_cash_register_shifts_open_key"
        ON "cash_register_shifts" ("tenantId", "open_idempotency_key")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_cash_register_shifts_branch_opened"
        ON "cash_register_shifts" ("tenantId", "branchId", "opened_at" DESC)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_cash_register_shifts_user_opened"
        ON "cash_register_shifts" ("tenantId", "opened_by_user_id", "opened_at" DESC)
    `);

    // Guard: no DELETE; opening fields immutable; a CLOSED shift is frozen.
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_cash_register_shifts_guard() RETURNS trigger AS $func$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'cash_register_shifts: DELETE is not permitted';
        END IF;
        IF OLD."status" = 'CLOSED' THEN
          RAISE EXCEPTION 'cash_register_shifts: a closed shift cannot be changed';
        END IF;
        IF NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
           OR NEW."branchId" IS DISTINCT FROM OLD."branchId"
           OR NEW."accountId" IS DISTINCT FROM OLD."accountId"
           OR NEW."opened_by_user_id" IS DISTINCT FROM OLD."opened_by_user_id"
           OR NEW."opened_at" IS DISTINCT FROM OLD."opened_at"
           OR NEW."opening_amount" IS DISTINCT FROM OLD."opening_amount"
           OR NEW."system_balance_at_open" IS DISTINCT FROM OLD."system_balance_at_open"
           OR NEW."opening_note" IS DISTINCT FROM OLD."opening_note"
           OR NEW."open_idempotency_key" IS DISTINCT FROM OLD."open_idempotency_key" THEN
          RAISE EXCEPTION 'cash_register_shifts: the opening of a shift cannot be changed';
        END IF;
        RETURN NEW;
      END;
      $func$ LANGUAGE plpgsql
    `);
    await q.query(
      `DROP TRIGGER IF EXISTS cash_register_shifts_guard ON "cash_register_shifts"`,
    );
    await q.query(`
      CREATE TRIGGER cash_register_shifts_guard
      BEFORE UPDATE OR DELETE ON "cash_register_shifts"
      FOR EACH ROW EXECUTE FUNCTION trg_cash_register_shifts_guard()
    `);

    // ── 2. treasury_movements."shiftId" ───────────────────────────────────
    await q.query(
      `ALTER TABLE "treasury_movements" ADD COLUMN IF NOT EXISTS "shiftId" uuid NULL`,
    );
    await q.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_treasury_movements_shift') THEN
          ALTER TABLE "treasury_movements" ADD CONSTRAINT "FK_treasury_movements_shift"
            FOREIGN KEY ("shiftId") REFERENCES "cash_register_shifts"("id") ON DELETE RESTRICT;
        END IF;
      END $$
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_treasury_movements_shift"
        ON "treasury_movements" ("tenantId", "shiftId") WHERE "shiftId" IS NOT NULL
    `);
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_treasury_movements_shift_guard() RETURNS trigger AS $func$
      DECLARE s RECORD;
      BEGIN
        IF NEW."shiftId" IS NULL THEN
          RETURN NEW;
        END IF;
        SELECT "tenantId", "accountId", "status" INTO s
          FROM "cash_register_shifts" WHERE "id" = NEW."shiftId";
        IF NOT FOUND OR s."tenantId" <> NEW."tenantId" OR s."accountId" <> NEW."accountId" THEN
          RAISE EXCEPTION 'treasury_movements: shift % does not belong to this cash box', NEW."shiftId";
        END IF;
        IF s."status" <> 'OPEN' THEN
          RAISE EXCEPTION 'treasury_movements: shift % is closed; cash cannot be recorded against it', NEW."shiftId";
        END IF;
        RETURN NEW;
      END;
      $func$ LANGUAGE plpgsql
    `);
    await q.query(
      `DROP TRIGGER IF EXISTS treasury_movements_shift_guard ON "treasury_movements"`,
    );
    await q.query(`
      CREATE TRIGGER treasury_movements_shift_guard
      BEFORE INSERT ON "treasury_movements"
      FOR EACH ROW EXECUTE FUNCTION trg_treasury_movements_shift_guard()
    `);

    // ── 3. permissions and grants ─────────────────────────────────────────
    const C = CashRegisterShifts1730191300000;
    for (const p of C.NEW_PERMISSIONS) {
      await q.query(
        `INSERT INTO "permissions" ("name", "slug", "module", "description", "scope", "risk_level")
         VALUES ($1, $2, $3, $4, 'tenant', $5)
         ON CONFLICT (slug) DO NOTHING`,
        [p.name, p.slug, p.module, p.description, p.risk],
      );
    }
    for (const p of C.RECEPTIONIST_GRANTS) {
      await q.query(
        `INSERT INTO "permissions" ("name", "slug", "module", "scope")
         VALUES ($1, $2, $3, 'tenant')
         ON CONFLICT (slug) DO NOTHING`,
        [p.name, p.slug, p.module],
      );
    }
    for (const [slug, role] of Object.entries(C.ROLES)) {
      await q.query(
        `INSERT INTO "roles" ("name", "slug", "description", "is_system")
         SELECT $1, $2::varchar, $3, true
         WHERE NOT EXISTS (
           SELECT 1 FROM "roles" WHERE "slug" = $2::varchar AND "tenantId" IS NULL
         )`,
        [role.name, slug, role.description],
      );
    }
    const grants: Array<[string, string]> = [];
    for (const p of C.NEW_PERMISSIONS) {
      for (const role of p.roles) grants.push([role, p.slug]);
    }
    for (const p of C.RECEPTIONIST_GRANTS) grants.push(['receptionist', p.slug]);
    for (const [role, slug] of grants) {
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
    // Self-check: every grant must exist (a silent no-op would hide a missing role).
    for (const [role, slug] of grants) {
      const [row] = (await q.query(
        `SELECT COUNT(*)::int AS c
           FROM "role_permissions" rp
           JOIN "roles" r ON r.id = rp."roleId" AND r."tenantId" IS NULL
           JOIN "permissions" p ON p.id = rp."permissionId"
          WHERE r.slug = $1 AND p.slug = $2`,
        [role, slug],
      )) as Array<{ c: number }>;
      if (row.c < 1) {
        throw new Error(
          `CashRegisterShifts: grant ${role} → ${slug} was not written`,
        );
      }
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.FINANCE_MIGRATION_FORCE_DOWN !== 'true') {
      const [row] = (await q.query(
        `SELECT COUNT(*)::int AS c FROM "cash_register_shifts"`,
      )) as Array<{ c: number }>;
      if (row.c > 0) {
        throw new Error(
          `CashRegisterShifts down refused: ${row.c} shift(s) exist and are the audit record of counted cash. ` +
            `Set FINANCE_MIGRATION_FORCE_DOWN=true to override.`,
        );
      }
    }
    const C = CashRegisterShifts1730191300000;
    // Only the grants this migration owns. The pre-existing payments/invoices/refunds
    // permissions and the base roles are load-bearing elsewhere and stay.
    for (const p of C.RECEPTIONIST_GRANTS) {
      await q.query(
        `DELETE FROM "role_permissions"
          WHERE "roleId" IN (SELECT id FROM "roles" WHERE slug = 'receptionist' AND "tenantId" IS NULL)
            AND "permissionId" IN (SELECT id FROM "permissions" WHERE slug = $1)`,
        [p.slug],
      );
    }
    for (const p of C.NEW_PERMISSIONS) {
      await q.query(
        `DELETE FROM "role_permissions"
          WHERE "permissionId" IN (SELECT id FROM "permissions" WHERE slug = $1)`,
        [p.slug],
      );
      await q.query(`DELETE FROM "permissions" WHERE slug = $1`, [p.slug]);
    }
    await q.query(
      `DROP TRIGGER IF EXISTS treasury_movements_shift_guard ON "treasury_movements"`,
    );
    await q.query(
      `DROP FUNCTION IF EXISTS trg_treasury_movements_shift_guard()`,
    );
    await q.query(`DROP INDEX IF EXISTS "IDX_treasury_movements_shift"`);
    await q.query(
      `ALTER TABLE "treasury_movements" DROP CONSTRAINT IF EXISTS "FK_treasury_movements_shift"`,
    );
    // ALTER ... DROP COLUMN is DDL: the append-only row trigger does not fire.
    await q.query(
      `ALTER TABLE "treasury_movements" DROP COLUMN IF EXISTS "shiftId"`,
    );
    await q.query(
      `DROP TRIGGER IF EXISTS cash_register_shifts_guard ON "cash_register_shifts"`,
    );
    await q.query(`DROP TABLE IF EXISTS "cash_register_shifts"`);
    await q.query(`DROP FUNCTION IF EXISTS trg_cash_register_shifts_guard()`);
  }
}
