import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Financial Management — slice 1, "foundation" (spec 018, data-model §2.1/§6).
 *
 * Schema only; NO financial figure changes and NO new permission:
 *
 *  1. `tenant_finance_settings` — one row per tenant: the two per-capability
 *     go-live instants (treasury and compensation, both NULL = "not released"),
 *     the receptionist expense limit (0 = limited creators can't create), the
 *     default bank account (its FK ships with the treasury tables in slice 3).
 *     A row is created here for every existing tenant; tenants created later
 *     get theirs lazily from `readFinanceSettings`.
 *  2. `finance_state_transitions` — the authoritative, in-transaction audit
 *     trail of financial state changes (FR-086). APPEND-ONLY: a
 *     BEFORE UPDATE OR DELETE trigger (modelled on `trg_transactions_immutable`)
 *     raises, and `trg_finance_append_only()` is the shared function every later
 *     finance table reuses. No FK on `actor_user_id`: an FK with
 *     `ON DELETE SET NULL` would perform an UPDATE that the trigger forbids, and
 *     the audit row must outlive its user anyway.
 *  3. `financial_periods` — one row per CLOSED/REOPENED month (empty at first,
 *     so `assertFinancialDateOpen` works from day one).
 *  4. Grants of EXISTING permissions (OD-10 default, awaiting the user's
 *     confirmation at the slice-1 release gate): the Manager gets the day-to-day
 *     money permissions it lacked, and the Branch manager gets `invoices.read`
 *     (invoices are already branch-scoped). Roles and permission rows are
 *     seeded with guarded inserts so a migrate-before-first-boot database still
 *     ends with the grants; the text matches `rbac.constants.ts`.
 *
 * Idempotent. `down()` drops only what this migration created. It REFUSES while
 * any transition or period row exists, unless `FINANCE_MIGRATION_FORCE_DOWN=true`
 * (a code rollback must never silently destroy posted history), and it removes
 * only the grants listed below — none of which existed before this migration
 * (the Manager had no payment access; the Branch manager had no financial
 * permission at all).
 */
export class FinanceFoundation1730185000000 implements MigrationInterface {
  name = 'FinanceFoundation1730185000000';

  private static readonly MANAGER = {
    slug: 'manager',
    name: 'Operations Manager',
    description: 'Supervises staff, appointments and customers for the clinic.',
  };
  private static readonly BRANCH_MANAGER = {
    slug: 'branch_manager',
    name: 'Branch Manager',
    description:
      'Runs one branch. Sees and manages only the branch(es) they are assigned to — appointments, queue, schedules, patients and the branch activity log. No clinic finances, billing, settings or staff provisioning.',
  };

  /** Existing permissions (self-sufficient seed rows if the catalogue isn't seeded yet). */
  private static readonly PERMISSIONS: ReadonlyArray<{
    slug: string;
    name: string;
    module: string;
    description: string;
    risk: string;
  }> = [
    {
      slug: 'payments.read',
      name: 'Read payments',
      module: 'payments',
      description: 'View payment records and their status.',
      risk: 'low',
    },
    {
      slug: 'payments.manage',
      name: 'Manage payments',
      module: 'payments',
      description: 'Capture, void and reconcile payments for a tenant.',
      risk: 'high',
    },
    {
      slug: 'refunds.manage',
      name: 'Manage refunds',
      module: 'payments',
      description:
        'Issue refunds against captured payments. Directly moves money out of the platform.',
      risk: 'critical',
    },
    {
      slug: 'invoices.read',
      name: 'Read invoices',
      module: 'payments',
      description: 'View customer invoices.',
      risk: 'low',
    },
    {
      slug: 'invoices.manage',
      name: 'Manage invoices',
      module: 'payments',
      description: 'Create, edit and void customer invoices.',
      risk: 'high',
    },
    {
      slug: 'appointments.payment.collect',
      name: 'Mark a completed visit as paid',
      module: 'appointments',
      description:
        'Confirm that a completed visit’s consultation fee was collected at the clinic. Records a payment and counts it as a sale.',
      risk: 'high',
    },
  ];

  private static readonly GRANTS: ReadonlyArray<{
    role: string;
    permission: string;
  }> = [
    { role: 'manager', permission: 'payments.read' },
    { role: 'manager', permission: 'payments.manage' },
    { role: 'manager', permission: 'refunds.manage' },
    { role: 'manager', permission: 'invoices.read' },
    { role: 'manager', permission: 'invoices.manage' },
    { role: 'manager', permission: 'appointments.payment.collect' },
    { role: 'branch_manager', permission: 'invoices.read' },
  ];

  public async up(q: QueryRunner): Promise<void> {
    const { MANAGER, BRANCH_MANAGER, PERMISSIONS, GRANTS } =
      FinanceFoundation1730185000000;

    // ── 1. tenant_finance_settings ────────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "tenant_finance_settings" (
        "tenantId" uuid NOT NULL,
        "treasury_tracking_started_at" timestamptz,
        "compensation_tracking_started_at" timestamptz,
        "receptionist_expense_limit" numeric(14,2) NOT NULL DEFAULT 0,
        "default_bank_account_id" uuid,
        "updated_by_user_id" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_tenant_finance_settings" PRIMARY KEY ("tenantId"),
        CONSTRAINT "CHK_tenant_finance_settings_limit" CHECK ("receptionist_expense_limit" >= 0),
        CONSTRAINT "FK_tenant_finance_settings_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_tenant_finance_settings_updated_by" FOREIGN KEY ("updated_by_user_id")
          REFERENCES "users"("id") ON DELETE SET NULL
      )
    `);
    await q.query(`
      INSERT INTO "tenant_finance_settings" ("tenantId")
      SELECT "id" FROM "tenants"
      ON CONFLICT ("tenantId") DO NOTHING
    `);

    // ── 2. finance_state_transitions (append-only) ────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "finance_state_transitions" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "entity_type" varchar(32) NOT NULL,
        "entity_id" uuid NOT NULL,
        "from_status" varchar(24),
        "to_status" varchar(24),
        "actor_user_id" uuid,
        "self_approval" boolean NOT NULL DEFAULT false,
        "reason" text,
        "metadata" jsonb,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_finance_state_transitions" PRIMARY KEY ("id"),
        CONSTRAINT "FK_finance_state_transitions_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_finance_transitions_entity"
      ON "finance_state_transitions" ("tenantId", "entity_type", "entity_id", "created_at")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_finance_transitions_self_approval"
      ON "finance_state_transitions" ("tenantId", "self_approval") WHERE "self_approval"
    `);
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_finance_append_only() RETURNS trigger AS $func$
      BEGIN
        RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP;
      END;
      $func$ LANGUAGE plpgsql
    `);
    await q.query(
      `DROP TRIGGER IF EXISTS finance_state_transitions_no_mutate ON "finance_state_transitions"`,
    );
    await q.query(`
      CREATE TRIGGER finance_state_transitions_no_mutate
      BEFORE UPDATE OR DELETE ON "finance_state_transitions"
      FOR EACH ROW EXECUTE FUNCTION trg_finance_append_only()
    `);

    // ── 3. financial_periods ──────────────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "financial_periods" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "period" char(7) NOT NULL,
        "status" varchar(12) NOT NULL,
        "closed_at" timestamptz,
        "closed_by_user_id" uuid,
        "reopened_at" timestamptz,
        "reopened_by_user_id" uuid,
        "reopen_reason" text,
        "snapshot" jsonb NOT NULL,
        "version" integer NOT NULL DEFAULT 1,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_financial_periods" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_financial_periods_tenant_period" UNIQUE ("tenantId", "period"),
        CONSTRAINT "CHK_financial_periods_period" CHECK ("period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
        CONSTRAINT "CHK_financial_periods_status" CHECK ("status" IN ('CLOSED', 'REOPENED')),
        CONSTRAINT "FK_financial_periods_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT
      )
    `);

    // ── 4. Grants of existing permissions (OD-10 default) ─────────────────
    for (const p of PERMISSIONS) {
      await q.query(
        `INSERT INTO "permissions" ("name", "slug", "module", "description", "scope", "risk_level")
         VALUES ($1, $2, $3, $4, 'tenant', $5)
         ON CONFLICT (slug) DO NOTHING`,
        [p.name, p.slug, p.module, p.description, p.risk],
      );
    }
    for (const role of [MANAGER, BRANCH_MANAGER]) {
      await q.query(
        `INSERT INTO "roles" ("name", "slug", "description", "is_system")
         SELECT $1, $2::varchar, $3, true
         WHERE NOT EXISTS (
           SELECT 1 FROM "roles" WHERE "slug" = $2::varchar AND "tenantId" IS NULL
         )`,
        [role.name, role.slug, role.description],
      );
    }
    for (const g of GRANTS) {
      await q.query(
        `INSERT INTO "role_permissions" ("roleId", "permissionId")
         SELECT r.id, p.id
           FROM "roles" r, "permissions" p
          WHERE r.slug = $1 AND r."tenantId" IS NULL AND p.slug = $2
            AND NOT EXISTS (
              SELECT 1 FROM "role_permissions" rp
               WHERE rp."roleId" = r.id AND rp."permissionId" = p.id
            )`,
        [g.role, g.permission],
      );
    }

    const [missing] = (await q.query(
      `SELECT COUNT(*)::int AS c
         FROM unnest($1::text[], $2::text[]) AS expected(role_slug, perm_slug)
        WHERE NOT EXISTS (
          SELECT 1 FROM role_permissions rp
            JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
            JOIN permissions p ON p.id = rp."permissionId"
           WHERE r.slug = expected.role_slug AND p.slug = expected.perm_slug
        )`,
      [GRANTS.map((g) => g.role), GRANTS.map((g) => g.permission)],
    )) as [{ c: number }];
    if (Number(missing?.c) > 0) {
      throw new Error(
        `${FinanceFoundation1730185000000.name}: ${missing.c} expected role grant(s) are missing after the insert — investigate before considering this migration applied.`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    const { GRANTS } = FinanceFoundation1730185000000;

    if (process.env.FINANCE_MIGRATION_FORCE_DOWN !== 'true') {
      const [row] = (await q.query(
        `SELECT
           (SELECT COUNT(*) FROM "finance_state_transitions")::int AS transitions,
           (SELECT COUNT(*) FROM "financial_periods")::int AS periods`,
      )) as [{ transitions: number; periods: number }];
      if (Number(row.transitions) > 0 || Number(row.periods) > 0) {
        throw new Error(
          `${FinanceFoundation1730185000000.name}: refusing to drop finance history ` +
            `(${row.transitions} transitions, ${row.periods} periods). ` +
            'Set FINANCE_MIGRATION_FORCE_DOWN=true to override.',
        );
      }
    }

    for (const g of GRANTS) {
      await q.query(
        `DELETE FROM "role_permissions" rp
          USING "roles" r, "permissions" p
          WHERE rp."roleId" = r.id AND rp."permissionId" = p.id
            AND r.slug = $1 AND r."tenantId" IS NULL AND p.slug = $2`,
        [g.role, g.permission],
      );
    }
    await q.query(`DROP TABLE IF EXISTS "financial_periods"`);
    await q.query(
      `DROP TRIGGER IF EXISTS finance_state_transitions_no_mutate ON "finance_state_transitions"`,
    );
    await q.query(`DROP TABLE IF EXISTS "finance_state_transitions"`);
    await q.query(`DROP FUNCTION IF EXISTS trg_finance_append_only()`);
    await q.query(`DROP TABLE IF EXISTS "tenant_finance_settings"`);
  }
}
