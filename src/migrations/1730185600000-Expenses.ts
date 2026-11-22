import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Financial Management — slice 4, Expenses (spec 018, data-model §2.4, task T072).
 *
 * Tables:
 *  - `expense_categories` — ten system keys (seeded lazily per clinic by the
 *    service) plus custom ones; never deleted, only archived.
 *  - `expenses` — the accrual record. A column-guard trigger lets ONLY `status`,
 *    `paid_amount` and `payment_status` change and forbids DELETE (FR-015): a
 *    correction is a void (unpaid) or a REVERSAL row plus a replacement.
 *  - `expense_allocations` — APPEND-ONLY; Σ amount = the expense amount exactly.
 *    `branchId` is NULL for the share that no branch owns (the payout-fee
 *    remainder, FR-016): clinic-wide callers read it as "unattributed".
 *  - `expense_payments` — APPEND-ONLY; a payment (> 0) or a payee refund (< 0,
 *    reverses a payment), each tied to the treasury movement written with it.
 *  - `recurring_expense_rules` — monthly / quarterly / yearly templates; the
 *    generator's idempotency comes from `expenses.source_key`.
 *
 * Permissions (four, guarded inserts) ship in the SAME migration as the
 * Expenses tab (CHK162): `expenses.read` (owner, manager, branch manager),
 * `expenses.create` (+ receptionist, who is a LIMITED creator: C5, FR-063),
 * `expenses.manage` (owner, manager, branch manager) and `expenses.configure`
 * (owner, manager). The text and risk levels match `rbac.constants.ts`.
 *
 * Idempotent. `down()` REFUSES once any expense row exists (money records are
 * never silently destroyed) unless `FINANCE_MIGRATION_FORCE_DOWN=true`.
 */
export class Expenses1730185600000 implements MigrationInterface {
  name = 'Expenses1730185600000';

  private static readonly PERMISSIONS: ReadonlyArray<{
    slug: string;
    name: string;
    risk: string;
    description: string;
    roles: readonly string[];
  }> = [
    {
      slug: 'expenses.read',
      name: 'View expenses',
      risk: 'low',
      description:
        'View the clinic’s expense register: amounts, categories, payments and history.',
      roles: ['owner', 'manager', 'branch_manager'],
    },
    {
      slug: 'expenses.create',
      name: 'Create expenses',
      risk: 'medium',
      description:
        'Record an expense. Without “Manage expenses” the amount is capped by the clinic’s receptionist limit and limited to the user’s own branch.',
      roles: ['owner', 'manager', 'branch_manager', 'receptionist'],
    },
    {
      slug: 'expenses.manage',
      name: 'Manage expenses',
      risk: 'high',
      description:
        'Pay recorded expenses, record payee refunds, and void or reverse expenses.',
      roles: ['owner', 'manager', 'branch_manager'],
    },
    {
      slug: 'expenses.configure',
      name: 'Configure expense categories and recurring rules',
      risk: 'medium',
      description:
        'Add and archive expense categories and manage recurring expense rules.',
      roles: ['owner', 'manager'],
    },
  ];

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
    // ── 1. expense_categories ─────────────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "expense_categories" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "key" varchar(48) NOT NULL,
        "name" varchar(120) NULL,
        "is_system" boolean NOT NULL DEFAULT false,
        "archived_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_expense_categories" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_expense_categories_name"
          CHECK ("is_system" OR "name" IS NOT NULL),
        CONSTRAINT "FK_expense_categories_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_expense_categories_key"
        ON "expense_categories" ("tenantId", "key")
    `);

    // ── 2. recurring_expense_rules ────────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "recurring_expense_rules" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "categoryId" uuid NOT NULL,
        "amount" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "payee" varchar(200) NOT NULL,
        "description" text NULL,
        "allocation" varchar(8) NOT NULL,
        "branchId" uuid NULL,
        "allocations" jsonb NULL,
        "frequency" varchar(10) NOT NULL,
        "day_of_period" smallint NOT NULL,
        "start_on" date NOT NULL,
        "end_on" date NULL,
        "status" varchar(8) NOT NULL DEFAULT 'ACTIVE',
        "last_generated_period" varchar(7) NULL,
        "created_by_user_id" uuid NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_recurring_expense_rules" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_recurring_expense_rules_amount" CHECK ("amount" > 0),
        CONSTRAINT "CHK_recurring_expense_rules_frequency"
          CHECK ("frequency" IN ('MONTHLY','QUARTERLY','YEARLY')),
        CONSTRAINT "CHK_recurring_expense_rules_day"
          CHECK ("day_of_period" BETWEEN 1 AND 28),
        CONSTRAINT "CHK_recurring_expense_rules_status"
          CHECK ("status" IN ('ACTIVE','PAUSED','ENDED')),
        CONSTRAINT "CHK_recurring_expense_rules_allocation"
          CHECK ("allocation" IN ('BRANCH','SHARED')
            AND ("allocation" <> 'BRANCH' OR "branchId" IS NOT NULL)),
        CONSTRAINT "FK_recurring_expense_rules_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_recurring_expense_rules_category" FOREIGN KEY ("categoryId")
          REFERENCES "expense_categories"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_recurring_expense_rules_branch" FOREIGN KEY ("branchId")
          REFERENCES "branches"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_recurring_expense_rules_due"
        ON "recurring_expense_rules" ("status", "start_on")
        WHERE "status" = 'ACTIVE'
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_recurring_expense_rules_tenant"
        ON "recurring_expense_rules" ("tenantId", "status")
    `);

    // ── 3. expenses (column-guarded) ──────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "expenses" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "categoryId" uuid NOT NULL,
        "amount" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "kind" varchar(10) NOT NULL DEFAULT 'EXPENSE',
        "reverses_expense_id" uuid NULL,
        "incurred_on" date NOT NULL,
        "original_incurred_on" date NULL,
        "due_on" date NULL,
        "payee" varchar(200) NOT NULL,
        "description" text NULL,
        "allocation" varchar(8) NOT NULL,
        "branchId" uuid NULL,
        "status" varchar(10) NOT NULL DEFAULT 'POSTED',
        "paid_amount" numeric(14,2) NOT NULL DEFAULT 0,
        "payment_status" varchar(16) NOT NULL DEFAULT 'UNPAID',
        "source" varchar(10) NOT NULL DEFAULT 'MANUAL',
        "recurringRuleId" uuid NULL,
        "source_key" varchar(120) NULL,
        "idempotency_key" varchar(128) NULL,
        "receipt_file_key" varchar(512) NULL,
        "created_by_user_id" uuid NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_expenses" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_expenses_kind" CHECK ("kind" IN ('EXPENSE','REVERSAL')),
        CONSTRAINT "CHK_expenses_amount" CHECK (
          ("kind" = 'EXPENSE' AND "amount" > 0)
          OR ("kind" = 'REVERSAL' AND "amount" < 0 AND "reverses_expense_id" IS NOT NULL)),
        CONSTRAINT "CHK_expenses_status" CHECK ("status" IN ('POSTED','VOID','REVERSED')),
        CONSTRAINT "CHK_expenses_payment_status"
          CHECK ("payment_status" IN ('UNPAID','PARTIALLY_PAID','PAID')),
        CONSTRAINT "CHK_expenses_source" CHECK ("source" IN ('MANUAL','RECURRING','SYSTEM')),
        CONSTRAINT "CHK_expenses_allocation" CHECK (
          "allocation" IN ('BRANCH','SHARED')
          AND ("allocation" <> 'BRANCH' OR "branchId" IS NOT NULL)),
        CONSTRAINT "CHK_expenses_paid" CHECK ("paid_amount" >= 0),
        CONSTRAINT "FK_expenses_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_expenses_category" FOREIGN KEY ("categoryId")
          REFERENCES "expense_categories"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_expenses_branch" FOREIGN KEY ("branchId")
          REFERENCES "branches"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_expenses_reverses" FOREIGN KEY ("reverses_expense_id")
          REFERENCES "expenses"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_expenses_rule" FOREIGN KEY ("recurringRuleId")
          REFERENCES "recurring_expense_rules"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_expenses_source_key"
        ON "expenses" ("tenantId", "source_key") WHERE "source_key" IS NOT NULL
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_expenses_idempotency_key"
        ON "expenses" ("tenantId", "idempotency_key") WHERE "idempotency_key" IS NOT NULL
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_expenses_incurred"
        ON "expenses" ("tenantId", "incurred_on")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_expenses_open_due"
        ON "expenses" ("tenantId", "due_on")
        WHERE "status" = 'POSTED' AND "payment_status" <> 'PAID' AND "due_on" IS NOT NULL
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_expenses_reverses"
        ON "expenses" ("reverses_expense_id") WHERE "reverses_expense_id" IS NOT NULL
    `);
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_expenses_column_guard() RETURNS trigger AS $func$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'expenses cannot be deleted: void or reverse the expense instead';
        END IF;
        IF NEW."amount" IS DISTINCT FROM OLD."amount"
           OR NEW."currency" IS DISTINCT FROM OLD."currency"
           OR NEW."incurred_on" IS DISTINCT FROM OLD."incurred_on"
           OR NEW."original_incurred_on" IS DISTINCT FROM OLD."original_incurred_on"
           OR NEW."categoryId" IS DISTINCT FROM OLD."categoryId"
           OR NEW."allocation" IS DISTINCT FROM OLD."allocation"
           OR NEW."branchId" IS DISTINCT FROM OLD."branchId"
           OR NEW."kind" IS DISTINCT FROM OLD."kind"
           OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId" THEN
          RAISE EXCEPTION 'expenses are immutable: only status, paid_amount and payment_status may change';
        END IF;
        RETURN NEW;
      END;
      $func$ LANGUAGE plpgsql
    `);
    await q.query(`DROP TRIGGER IF EXISTS expenses_column_guard ON "expenses"`);
    await q.query(`
      CREATE TRIGGER expenses_column_guard
      BEFORE UPDATE OR DELETE ON "expenses"
      FOR EACH ROW EXECUTE FUNCTION trg_expenses_column_guard()
    `);

    // ── 4. expense_allocations (append-only) ──────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "expense_allocations" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "expenseId" uuid NOT NULL,
        "branchId" uuid NULL,
        "amount" numeric(14,2) NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_expense_allocations" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_expense_allocations_amount" CHECK ("amount" <> 0),
        CONSTRAINT "FK_expense_allocations_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_expense_allocations_expense" FOREIGN KEY ("expenseId")
          REFERENCES "expenses"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_expense_allocations_branch" FOREIGN KEY ("branchId")
          REFERENCES "branches"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_expense_allocations_branch"
        ON "expense_allocations" ("expenseId", "branchId") WHERE "branchId" IS NOT NULL
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_expense_allocations_unattributed"
        ON "expense_allocations" ("expenseId") WHERE "branchId" IS NULL
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_expense_allocations_branch"
        ON "expense_allocations" ("tenantId", "branchId")
    `);

    // ── 5. expense_payments (append-only) ─────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "expense_payments" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "expenseId" uuid NOT NULL,
        "amount" numeric(14,2) NOT NULL,
        "paid_on" date NOT NULL,
        "method" varchar(16) NOT NULL,
        "treasuryAccountId" uuid NOT NULL,
        "treasuryMovementId" uuid NOT NULL,
        "reverses_payment_id" uuid NULL,
        "idempotency_key" varchar(128) NULL,
        "reason" text NULL,
        "created_by_user_id" uuid NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_expense_payments" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_expense_payments_amount" CHECK (
          ("amount" > 0 AND "reverses_payment_id" IS NULL)
          OR ("amount" < 0 AND "reverses_payment_id" IS NOT NULL)),
        CONSTRAINT "CHK_expense_payments_method"
          CHECK ("method" IN ('cash','card','bank_transfer','gateway')),
        CONSTRAINT "FK_expense_payments_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_expense_payments_expense" FOREIGN KEY ("expenseId")
          REFERENCES "expenses"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_expense_payments_account" FOREIGN KEY ("treasuryAccountId")
          REFERENCES "treasury_accounts"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_expense_payments_movement" FOREIGN KEY ("treasuryMovementId")
          REFERENCES "treasury_movements"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_expense_payments_reverses" FOREIGN KEY ("reverses_payment_id")
          REFERENCES "expense_payments"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_expense_payments_idempotency_key"
        ON "expense_payments" ("tenantId", "idempotency_key") WHERE "idempotency_key" IS NOT NULL
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_expense_payments_movement"
        ON "expense_payments" ("treasuryMovementId")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_expense_payments_expense"
        ON "expense_payments" ("expenseId")
    `);

    // One append-only trigger function for the two history tables of this migration.
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_expenses_append_only() RETURNS trigger AS $func$
      BEGIN
        RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP;
      END;
      $func$ LANGUAGE plpgsql
    `);
    for (const table of ['expense_allocations', 'expense_payments']) {
      await q.query(
        `DROP TRIGGER IF EXISTS ${table}_no_mutate ON "${table}"`,
      );
      await q.query(`
        CREATE TRIGGER ${table}_no_mutate
        BEFORE UPDATE OR DELETE ON "${table}"
        FOR EACH ROW EXECUTE FUNCTION trg_expenses_append_only()
      `);
    }

    // ── 6. permissions and grants ─────────────────────────────────────────
    for (const permission of Expenses1730185600000.PERMISSIONS) {
      await q.query(
        `INSERT INTO "permissions" ("name", "slug", "module", "description", "scope", "risk_level")
         VALUES ($1, $2, 'expenses', $3, 'tenant', $4)
         ON CONFLICT (slug) DO NOTHING`,
        [permission.name, permission.slug, permission.description, permission.risk],
      );
    }
    const neededRoles = new Set(
      Expenses1730185600000.PERMISSIONS.flatMap((p) => [...p.roles]),
    );
    for (const slug of neededRoles) {
      const role = Expenses1730185600000.ROLES[slug];
      await q.query(
        `INSERT INTO "roles" ("name", "slug", "description", "is_system")
         SELECT $1, $2::varchar, $3, true
         WHERE NOT EXISTS (
           SELECT 1 FROM "roles" WHERE "slug" = $2::varchar AND "tenantId" IS NULL
         )`,
        [role.name, slug, role.description],
      );
    }
    for (const permission of Expenses1730185600000.PERMISSIONS) {
      for (const roleSlug of permission.roles) {
        await q.query(
          `INSERT INTO "role_permissions" ("roleId", "permissionId")
           SELECT r.id, p.id
             FROM "roles" r, "permissions" p
            WHERE r.slug = $1 AND r."tenantId" IS NULL AND p.slug = $2
              AND NOT EXISTS (
                SELECT 1 FROM "role_permissions" rp
                 WHERE rp."roleId" = r.id AND rp."permissionId" = p.id
              )`,
          [roleSlug, permission.slug],
        );
      }
    }
    const expected = Expenses1730185600000.PERMISSIONS.reduce(
      (n, p) => n + p.roles.length,
      0,
    );
    const [written] = (await q.query(
      `SELECT COUNT(*)::int AS c
         FROM "role_permissions" rp
         JOIN "roles" r ON r.id = rp."roleId" AND r."tenantId" IS NULL
         JOIN "permissions" p ON p.id = rp."permissionId"
        WHERE p.slug = ANY($1::text[])`,
      [Expenses1730185600000.PERMISSIONS.map((p) => p.slug)],
    )) as Array<{ c: number }>;
    if (written.c < expected) {
      throw new Error(
        `Expenses: ${expected - written.c} permission grant(s) were not written`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.FINANCE_MIGRATION_FORCE_DOWN !== 'true') {
      const [row] = (await q.query(`
        SELECT (SELECT COUNT(*) FROM "expenses")::int AS expenses,
               (SELECT COUNT(*) FROM "expense_payments")::int AS payments
      `)) as Array<{ expenses: number; payments: number }>;
      if (row.expenses > 0 || row.payments > 0) {
        throw new Error(
          `Expenses down refused: ${row.expenses} expense(s) and ${row.payments} payment(s) exist ` +
            `and cannot be re-derived. Set FINANCE_MIGRATION_FORCE_DOWN=true to override.`,
        );
      }
    }
    const slugs = Expenses1730185600000.PERMISSIONS.map((p) => p.slug);
    await q.query(
      `DELETE FROM "role_permissions"
        WHERE "permissionId" IN (SELECT id FROM "permissions" WHERE slug = ANY($1::text[]))`,
      [slugs],
    );
    await q.query(`DELETE FROM "permissions" WHERE slug = ANY($1::text[])`, [
      slugs,
    ]);
    for (const table of ['expense_allocations', 'expense_payments']) {
      await q.query(
        `DROP TRIGGER IF EXISTS ${table}_no_mutate ON "${table}"`,
      );
    }
    await q.query(`DROP TABLE IF EXISTS "expense_payments"`);
    await q.query(`DROP TABLE IF EXISTS "expense_allocations"`);
    await q.query(`DROP TRIGGER IF EXISTS expenses_column_guard ON "expenses"`);
    await q.query(`DROP TABLE IF EXISTS "expenses"`);
    await q.query(`DROP TABLE IF EXISTS "recurring_expense_rules"`);
    await q.query(`DROP TABLE IF EXISTS "expense_categories"`);
    await q.query(`DROP FUNCTION IF EXISTS trg_expenses_column_guard()`);
    await q.query(`DROP FUNCTION IF EXISTS trg_expenses_append_only()`);
  }
}
