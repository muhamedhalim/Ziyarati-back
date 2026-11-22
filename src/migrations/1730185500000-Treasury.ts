import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Financial Management — slice 3, Treasury (spec 018, data-model §2.3, R7–R11,
 * task T049).
 *
 * Tables:
 *  - `treasury_accounts` — CASH_BOX (one per branch + currency), BANK, and the
 *    system GATEWAY_CLEARING account (one per currency). Two partial unique
 *    indexes enforce the "one" of each; a CHECK ties the kind to the branch.
 *  - `treasury_movements` — APPEND-ONLY (its own trigger function, so reverting the foundation
 *    migration never depends on it). `amount > 0` with a direction,
 *    `UNIQUE (tenantId, source_key)` so every hook is idempotent, indexes for the
 *    balance and period reads.
 *  - `treasury_movement_matches` — one row per movement; unmatching keeps it.
 *  - `treasury_adjustments` — PROPOSED → APPROVED | REJECTED, including the
 *    system-calculated CLEARING_OPENING proposal (at most one PROPOSED/APPROVED
 *    per account, OD-11).
 * Columns on existing tables: `refunds.treasury_account_id` (the account a
 * counter refund paid from) and the FK behind
 * `tenant_finance_settings.default_bank_account_id`.
 *
 * Treasury go-live (Q4, R11): `treasury_tracking_started_at` is set to the
 * deploy instant for every existing tenant that has none. Events before it
 * write nothing; the gateway money captured earlier is covered by the
 * system-calculated clearing opening (T057).
 *
 * Permissions (six, guarded inserts, grants per the spec's matrix) ship in the
 * SAME migration as the Treasury tab (CHK162): `treasury.read` (owner, manager,
 * branch manager — branch-scoped), `treasury.manage` and
 * `treasury.adjust.propose` (owner, manager), `treasury.adjust.approve`,
 * `treasury.opening.set` and `finance.settings.manage` (owner). The text and
 * risk levels match `rbac.constants.ts` / `permission-metadata.ts`.
 *
 * Idempotent. `down()` REFUSES once any account, movement or adjustment exists
 * (they cannot be re-derived) unless `FINANCE_MIGRATION_FORCE_DOWN=true`.
 */
export class Treasury1730185500000 implements MigrationInterface {
  name = 'Treasury1730185500000';

  private static readonly PERMISSIONS: ReadonlyArray<{
    slug: string;
    name: string;
    module: string;
    risk: string;
    description: string;
    roles: readonly string[];
  }> = [
    {
      slug: 'treasury.read',
      name: 'View treasury',
      module: 'treasury',
      risk: 'low',
      description:
        'View the clinic’s cash boxes, bank accounts and gateway clearing: balances, movements and reconciliation.',
      roles: ['owner', 'manager', 'branch_manager'],
    },
    {
      slug: 'treasury.manage',
      name: 'Manage treasury accounts and transfers',
      module: 'treasury',
      risk: 'high',
      description:
        'Create and archive bank accounts, move money between accounts and match movements to statements.',
      roles: ['owner', 'manager'],
    },
    {
      slug: 'treasury.adjust.propose',
      name: 'Propose treasury adjustments',
      module: 'treasury',
      risk: 'medium',
      description:
        'Propose a correction to an account balance. It changes nothing until an approver accepts it.',
      roles: ['owner', 'manager'],
    },
    {
      slug: 'treasury.adjust.approve',
      name: 'Approve treasury adjustments',
      module: 'treasury',
      risk: 'critical',
      description:
        'Approve or reject proposed balance corrections and the calculated gateway-clearing opening balance.',
      roles: ['owner'],
    },
    {
      slug: 'treasury.opening.set',
      name: 'Set treasury opening balances',
      module: 'treasury',
      risk: 'critical',
      description:
        'Enter the opening balance of an account, once, before the first month is closed.',
      roles: ['owner'],
    },
    {
      slug: 'finance.settings.manage',
      name: 'Manage finance settings',
      module: 'finance',
      risk: 'high',
      description:
        'Set the receptionist expense limit and the default bank account.',
      roles: ['owner'],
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
  };

  public async up(q: QueryRunner): Promise<void> {
    // ── 1. treasury_accounts ──────────────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "treasury_accounts" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "kind" varchar(16) NOT NULL,
        "branchId" uuid NULL,
        "currency" char(3) NOT NULL,
        "name" varchar(120) NOT NULL,
        "bank_name" varchar(120) NULL,
        "account_last4" char(4) NULL,
        "is_system" boolean NOT NULL DEFAULT false,
        "archived_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_treasury_accounts" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_treasury_accounts_kind"
          CHECK ("kind" IN ('CASH_BOX','BANK','GATEWAY_CLEARING')),
        CONSTRAINT "CHK_treasury_accounts_branch"
          CHECK (("kind" = 'CASH_BOX' AND "branchId" IS NOT NULL)
              OR ("kind" = 'BANK')
              OR ("kind" = 'GATEWAY_CLEARING' AND "branchId" IS NULL)),
        CONSTRAINT "CHK_treasury_accounts_bank_fields"
          CHECK ("kind" = 'BANK' OR ("bank_name" IS NULL AND "account_last4" IS NULL)),
        CONSTRAINT "FK_treasury_accounts_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_treasury_accounts_branch" FOREIGN KEY ("branchId")
          REFERENCES "branches"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_treasury_accounts_cash_box"
        ON "treasury_accounts" ("tenantId", "branchId", "currency")
        WHERE "kind" = 'CASH_BOX'
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_treasury_accounts_clearing"
        ON "treasury_accounts" ("tenantId", "currency")
        WHERE "kind" = 'GATEWAY_CLEARING'
    `);
    // One system default bank ("Main bank account") per currency: makes the lazy create race-safe.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_treasury_accounts_default_bank"
        ON "treasury_accounts" ("tenantId", "currency")
        WHERE "kind" = 'BANK' AND "is_system" = true
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_treasury_accounts_tenant"
        ON "treasury_accounts" ("tenantId", "kind")
    `);

    // ── 2. treasury_movements (append-only) ───────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "treasury_movements" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "accountId" uuid NOT NULL,
        "branchId" uuid NULL,
        "direction" varchar(3) NOT NULL,
        "amount" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "category" varchar(32) NOT NULL,
        "payment_method" varchar(16) NULL,
        "occurred_at" timestamptz NOT NULL,
        "business_date" date NOT NULL,
        "original_business_date" date NULL,
        "source_type" varchar(24) NOT NULL,
        "source_id" uuid NULL,
        "source_key" varchar(120) NOT NULL,
        "transfer_group_id" uuid NULL,
        "reverses_movement_id" uuid NULL,
        "created_by_user_id" uuid NULL,
        "reason" text NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_treasury_movements" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_treasury_movements_amount" CHECK ("amount" > 0),
        CONSTRAINT "CHK_treasury_movements_direction" CHECK ("direction" IN ('IN','OUT')),
        CONSTRAINT "CHK_treasury_movements_category" CHECK ("category" IN (
          'PATIENT_COLLECTION','GATEWAY_CAPTURE','PAYOUT_RECEIVED','PATIENT_REFUND',
          'EXPENSE_PAYMENT','EXPENSE_REFUND','COMPENSATION_PAYOUT','TRANSFER',
          'OPENING_BALANCE','ADJUSTMENT','CASH_CLOSE_DIFFERENCE','REVERSAL')),
        CONSTRAINT "CHK_treasury_movements_source_type" CHECK ("source_type" IN (
          'payment','refund','settlement','expense_payment','compensation_payout',
          'transfer','adjustment','opening','reversal')),
        CONSTRAINT "FK_treasury_movements_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_treasury_movements_account" FOREIGN KEY ("accountId")
          REFERENCES "treasury_accounts"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_treasury_movements_reverses" FOREIGN KEY ("reverses_movement_id")
          REFERENCES "treasury_movements"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_treasury_movements_source_key"
        ON "treasury_movements" ("tenantId", "source_key")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_treasury_movements_account_date"
        ON "treasury_movements" ("tenantId", "accountId", "business_date")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_treasury_movements_occurred"
        ON "treasury_movements" ("tenantId", "occurred_at")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_treasury_movements_source"
        ON "treasury_movements" ("tenantId", "source_type", "source_id")
    `);
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_treasury_movements_append_only() RETURNS trigger AS $func$
      BEGIN
        RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP;
      END;
      $func$ LANGUAGE plpgsql
    `);
    await q.query(
      `DROP TRIGGER IF EXISTS treasury_movements_no_mutate ON "treasury_movements"`,
    );
    await q.query(`
      CREATE TRIGGER treasury_movements_no_mutate
      BEFORE UPDATE OR DELETE ON "treasury_movements"
      FOR EACH ROW EXECUTE FUNCTION trg_treasury_movements_append_only()
    `);

    // ── 3. treasury_movement_matches ──────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "treasury_movement_matches" (
        "movementId" uuid NOT NULL,
        "tenantId" uuid NOT NULL,
        "statement_ref" varchar(120) NOT NULL,
        "matched_by_user_id" uuid NULL,
        "matched_at" timestamptz NOT NULL DEFAULT now(),
        "unmatched_at" timestamptz NULL,
        "unmatched_by_user_id" uuid NULL,
        CONSTRAINT "PK_treasury_movement_matches" PRIMARY KEY ("movementId"),
        CONSTRAINT "FK_treasury_movement_matches_movement" FOREIGN KEY ("movementId")
          REFERENCES "treasury_movements"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_treasury_movement_matches_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_treasury_matches_tenant"
        ON "treasury_movement_matches" ("tenantId", "unmatched_at")
    `);

    // ── 4. treasury_adjustments ───────────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "treasury_adjustments" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "accountId" uuid NOT NULL,
        "amount" numeric(14,2) NOT NULL,
        "source" varchar(16) NOT NULL DEFAULT 'MANUAL',
        "metadata" jsonb NULL,
        "cashClosingId" uuid NULL,
        "status" varchar(10) NOT NULL DEFAULT 'PROPOSED',
        "reason" text NOT NULL,
        "proposed_by_user_id" uuid NULL,
        "decided_by_user_id" uuid NULL,
        "decided_at" timestamptz NULL,
        "decision_reason" text NULL,
        "movementId" uuid NULL,
        "idempotency_key" varchar(120) NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_treasury_adjustments" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_treasury_adjustments_amount" CHECK ("amount" <> 0),
        CONSTRAINT "CHK_treasury_adjustments_source"
          CHECK ("source" IN ('MANUAL','CASH_CLOSE','CLEARING_OPENING')),
        CONSTRAINT "CHK_treasury_adjustments_status"
          CHECK ("status" IN ('PROPOSED','APPROVED','REJECTED')),
        CONSTRAINT "FK_treasury_adjustments_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_treasury_adjustments_account" FOREIGN KEY ("accountId")
          REFERENCES "treasury_accounts"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_treasury_adjustments_movement" FOREIGN KEY ("movementId")
          REFERENCES "treasury_movements"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_treasury_adjustments_clearing_opening"
        ON "treasury_adjustments" ("accountId")
        WHERE "source" = 'CLEARING_OPENING' AND "status" IN ('PROPOSED','APPROVED')
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_treasury_adjustments_idem"
        ON "treasury_adjustments" ("tenantId", "idempotency_key")
        WHERE "idempotency_key" IS NOT NULL
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_treasury_adjustments_status"
        ON "treasury_adjustments" ("tenantId", "status", "created_at")
    `);

    // ── 5. columns / FKs on existing tables ───────────────────────────────
    await q.query(
      `ALTER TABLE "refunds" ADD COLUMN IF NOT EXISTS "treasury_account_id" uuid NULL`,
    );
    await q.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_refunds_treasury_account') THEN
          ALTER TABLE "refunds" ADD CONSTRAINT "FK_refunds_treasury_account"
            FOREIGN KEY ("treasury_account_id") REFERENCES "treasury_accounts"("id") ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_tenant_finance_settings_default_bank') THEN
          ALTER TABLE "tenant_finance_settings" ADD CONSTRAINT "FK_tenant_finance_settings_default_bank"
            FOREIGN KEY ("default_bank_account_id") REFERENCES "treasury_accounts"("id") ON DELETE SET NULL;
        END IF;
      END $$
    `);

    // ── 6. treasury go-live (Q4, R11) ─────────────────────────────────────
    await q.query(`
      UPDATE "tenant_finance_settings"
         SET "treasury_tracking_started_at" = now()
       WHERE "treasury_tracking_started_at" IS NULL
    `);

    // ── 7. permissions and grants ─────────────────────────────────────────
    for (const permission of Treasury1730185500000.PERMISSIONS) {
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
    }
    const neededRoles = new Set(
      Treasury1730185500000.PERMISSIONS.flatMap((p) => [...p.roles]),
    );
    for (const slug of neededRoles) {
      const role = Treasury1730185500000.ROLES[slug];
      await q.query(
        `INSERT INTO "roles" ("name", "slug", "description", "is_system")
         SELECT $1, $2::varchar, $3, true
         WHERE NOT EXISTS (
           SELECT 1 FROM "roles" WHERE "slug" = $2::varchar AND "tenantId" IS NULL
         )`,
        [role.name, slug, role.description],
      );
    }
    for (const permission of Treasury1730185500000.PERMISSIONS) {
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
    const expected = Treasury1730185500000.PERMISSIONS.reduce(
      (n, p) => n + p.roles.length,
      0,
    );
    const [written] = (await q.query(
      `SELECT COUNT(*)::int AS c
         FROM "role_permissions" rp
         JOIN "roles" r ON r.id = rp."roleId" AND r."tenantId" IS NULL
         JOIN "permissions" p ON p.id = rp."permissionId"
        WHERE p.slug = ANY($1::text[])`,
      [Treasury1730185500000.PERMISSIONS.map((p) => p.slug)],
    )) as Array<{ c: number }>;
    if (written.c < expected) {
      throw new Error(
        `Treasury: ${expected - written.c} permission grant(s) were not written`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.FINANCE_MIGRATION_FORCE_DOWN !== 'true') {
      const [row] = (await q.query(`
        SELECT (SELECT COUNT(*) FROM "treasury_accounts")::int AS accounts,
               (SELECT COUNT(*) FROM "treasury_movements")::int AS movements,
               (SELECT COUNT(*) FROM "treasury_adjustments")::int AS adjustments
      `)) as Array<{
        accounts: number;
        movements: number;
        adjustments: number;
      }>;
      if (row.accounts > 0 || row.movements > 0 || row.adjustments > 0) {
        throw new Error(
          `Treasury down refused: ${row.accounts} account(s), ${row.movements} movement(s) and ` +
            `${row.adjustments} adjustment(s) exist and cannot be re-derived. ` +
            `Set FINANCE_MIGRATION_FORCE_DOWN=true to override.`,
        );
      }
    }
    const slugs = Treasury1730185500000.PERMISSIONS.map((p) => p.slug);
    await q.query(
      `DELETE FROM "role_permissions"
        WHERE "permissionId" IN (SELECT id FROM "permissions" WHERE slug = ANY($1::text[]))`,
      [slugs],
    );
    await q.query(`DELETE FROM "permissions" WHERE slug = ANY($1::text[])`, [
      slugs,
    ]);
    await q.query(
      `ALTER TABLE "tenant_finance_settings" DROP CONSTRAINT IF EXISTS "FK_tenant_finance_settings_default_bank"`,
    );
    await q.query(
      `UPDATE "tenant_finance_settings"
          SET "default_bank_account_id" = NULL, "treasury_tracking_started_at" = NULL`,
    );
    await q.query(
      `ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "FK_refunds_treasury_account"`,
    );
    await q.query(
      `ALTER TABLE "refunds" DROP COLUMN IF EXISTS "treasury_account_id"`,
    );
    await q.query(`DROP TABLE IF EXISTS "treasury_adjustments"`);
    await q.query(`DROP TABLE IF EXISTS "treasury_movement_matches"`);
    await q.query(
      `DROP TRIGGER IF EXISTS treasury_movements_no_mutate ON "treasury_movements"`,
    );
    await q.query(`DROP TABLE IF EXISTS "treasury_movements"`);
    await q.query(
      `DROP FUNCTION IF EXISTS trg_treasury_movements_append_only()`,
    );
    await q.query(`DROP TABLE IF EXISTS "treasury_accounts"`);
  }
}
