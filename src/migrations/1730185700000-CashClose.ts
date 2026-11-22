import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Financial Management — slice 5, Daily cash close (spec 018, data-model §2.3,
 * FR-039a..g, task T085).
 *
 * Tables:
 *  - `cash_closings` — one row per cash box and branch-local business date
 *    (`UNIQUE (tenantId, accountId, business_date)`): OPEN → SUBMITTED →
 *    APPROVED | REJECTED → (recount) SUBMITTED. A partial index serves the
 *    cash-day rule's "latest SUBMITTED/APPROVED date" lookup with one indexed
 *    statement.
 *  - `cash_closing_submissions` — APPEND-ONLY (its own trigger function so the
 *    foundation revert never depends on it): the expected amount with its
 *    components, the count, the difference and the reason, one row per
 *    submission (every recount is kept). `UNIQUE (tenantId, idempotency_key)`.
 * Plus the FK `treasury_adjustments.cashClosingId → cash_closings` (the column
 * shipped with the Treasury migration as a plain uuid).
 *
 * Permission (one, guarded insert) ships in the SAME migration as the Daily
 * cash close section (CHK162): `cash_close.submit` for owner, manager, branch
 * manager and — OD-10 default — the receptionist, who may submit (never approve)
 * their own branch's close. The text and risk level match `rbac.constants.ts`.
 *
 * Idempotent. `down()` REFUSES once any cash close exists (it is the audit record
 * of counted cash) unless `FINANCE_MIGRATION_FORCE_DOWN=true`.
 */
export class CashClose1730185700000 implements MigrationInterface {
  name = 'CashClose1730185700000';

  private static readonly PERMISSION = {
    slug: 'cash_close.submit',
    name: 'Submit the daily cash close',
    module: 'treasury',
    risk: 'medium',
    description:
      'Count a branch cash box at the end of the day and submit the close. The difference is only posted after an approver accepts it.',
    roles: ['owner', 'manager', 'branch_manager', 'receptionist'] as const,
  };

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
    // ── 1. cash_closings ──────────────────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "cash_closings" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "branchId" uuid NOT NULL,
        "accountId" uuid NOT NULL,
        "business_date" date NOT NULL,
        "status" varchar(10) NOT NULL DEFAULT 'OPEN',
        "latest_submission_id" uuid NULL,
        "decided_by_user_id" uuid NULL,
        "decided_at" timestamptz NULL,
        "decision_reason" text NULL,
        "version" integer NOT NULL DEFAULT 1,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cash_closings" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_cash_closings_status"
          CHECK ("status" IN ('OPEN','SUBMITTED','APPROVED','REJECTED')),
        CONSTRAINT "FK_cash_closings_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_cash_closings_branch" FOREIGN KEY ("branchId")
          REFERENCES "branches"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_cash_closings_account" FOREIGN KEY ("accountId")
          REFERENCES "treasury_accounts"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_cash_closings_account_date"
        ON "cash_closings" ("tenantId", "accountId", "business_date")
    `);
    // The cash-day rule (FR-039f): latest SUBMITTED / APPROVED date of an account.
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_cash_closings_latest_closed"
        ON "cash_closings" ("tenantId", "accountId", "business_date" DESC)
        WHERE "status" IN ('SUBMITTED','APPROVED')
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_cash_closings_branch_date"
        ON "cash_closings" ("tenantId", "branchId", "business_date" DESC)
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_cash_closings_pending"
        ON "cash_closings" ("tenantId", "status")
        WHERE "status" = 'SUBMITTED'
    `);

    // ── 2. cash_closing_submissions (append-only) ─────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "cash_closing_submissions" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "cashClosingId" uuid NOT NULL,
        "opening_amount" numeric(14,2) NOT NULL,
        "cash_in" numeric(14,2) NOT NULL,
        "cash_out" numeric(14,2) NOT NULL,
        "expected_amount" numeric(14,2) NOT NULL,
        "counted_amount" numeric(14,2) NOT NULL,
        "difference" numeric(14,2) NOT NULL,
        "reason" text NULL,
        "adjustmentId" uuid NULL,
        "submitted_by_user_id" uuid NULL,
        "submitted_at" timestamptz NOT NULL DEFAULT now(),
        "idempotency_key" varchar(120) NOT NULL,
        CONSTRAINT "PK_cash_closing_submissions" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_cash_closing_submissions_counted" CHECK ("counted_amount" >= 0),
        CONSTRAINT "CHK_cash_closing_submissions_difference"
          CHECK ("difference" = "counted_amount" - "expected_amount"),
        CONSTRAINT "FK_cash_closing_submissions_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_cash_closing_submissions_closing" FOREIGN KEY ("cashClosingId")
          REFERENCES "cash_closings"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_cash_closing_submissions_adjustment" FOREIGN KEY ("adjustmentId")
          REFERENCES "treasury_adjustments"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_cash_closing_submissions_idem"
        ON "cash_closing_submissions" ("tenantId", "idempotency_key")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_cash_closing_submissions_closing"
        ON "cash_closing_submissions" ("tenantId", "cashClosingId", "submitted_at")
    `);
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_cash_closing_submissions_append_only() RETURNS trigger AS $func$
      BEGIN
        RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP;
      END;
      $func$ LANGUAGE plpgsql
    `);
    await q.query(
      `DROP TRIGGER IF EXISTS cash_closing_submissions_no_mutate ON "cash_closing_submissions"`,
    );
    await q.query(`
      CREATE TRIGGER cash_closing_submissions_no_mutate
      BEFORE UPDATE OR DELETE ON "cash_closing_submissions"
      FOR EACH ROW EXECUTE FUNCTION trg_cash_closing_submissions_append_only()
    `);

    // ── 3. FKs that close the circle ──────────────────────────────────────
    await q.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_cash_closings_latest_submission') THEN
          ALTER TABLE "cash_closings" ADD CONSTRAINT "FK_cash_closings_latest_submission"
            FOREIGN KEY ("latest_submission_id") REFERENCES "cash_closing_submissions"("id") ON DELETE RESTRICT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_treasury_adjustments_cash_closing') THEN
          ALTER TABLE "treasury_adjustments" ADD CONSTRAINT "FK_treasury_adjustments_cash_closing"
            FOREIGN KEY ("cashClosingId") REFERENCES "cash_closings"("id") ON DELETE RESTRICT;
        END IF;
      END $$
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_treasury_adjustments_cash_closing"
        ON "treasury_adjustments" ("cashClosingId") WHERE "cashClosingId" IS NOT NULL
    `);

    // ── 4. permission and grants ──────────────────────────────────────────
    const permission = CashClose1730185700000.PERMISSION;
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
      const role = CashClose1730185700000.ROLES[slug];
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
        `CashClose: ${permission.roles.length - written.c} permission grant(s) were not written`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.FINANCE_MIGRATION_FORCE_DOWN !== 'true') {
      const [row] = (await q.query(
        `SELECT COUNT(*)::int AS closings FROM "cash_closings"`,
      )) as Array<{ closings: number }>;
      if (row.closings > 0) {
        throw new Error(
          `CashClose down refused: ${row.closings} cash close(s) exist and are the audit record of counted cash. ` +
            `Set FINANCE_MIGRATION_FORCE_DOWN=true to override.`,
        );
      }
    }
    await q.query(
      `DELETE FROM "role_permissions"
        WHERE "permissionId" IN (SELECT id FROM "permissions" WHERE slug = $1)`,
      [CashClose1730185700000.PERMISSION.slug],
    );
    await q.query(`DELETE FROM "permissions" WHERE slug = $1`, [
      CashClose1730185700000.PERMISSION.slug,
    ]);
    await q.query(
      `DROP INDEX IF EXISTS "IDX_treasury_adjustments_cash_closing"`,
    );
    await q.query(
      `ALTER TABLE "treasury_adjustments" DROP CONSTRAINT IF EXISTS "FK_treasury_adjustments_cash_closing"`,
    );
    await q.query(
      `ALTER TABLE "cash_closings" DROP CONSTRAINT IF EXISTS "FK_cash_closings_latest_submission"`,
    );
    // Forced down with rows: the adjustments keep the id but lose the FK; the
    // submissions trigger is dropped with its table.
    await q.query(
      `UPDATE "treasury_adjustments" SET "cashClosingId" = NULL WHERE "cashClosingId" IS NOT NULL`,
    );
    await q.query(
      `DROP TRIGGER IF EXISTS cash_closing_submissions_no_mutate ON "cash_closing_submissions"`,
    );
    await q.query(`DROP TABLE IF EXISTS "cash_closing_submissions"`);
    await q.query(
      `DROP FUNCTION IF EXISTS trg_cash_closing_submissions_append_only()`,
    );
    await q.query(`DROP TABLE IF EXISTS "cash_closings"`);
  }
}
