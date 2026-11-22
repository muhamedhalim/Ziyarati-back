import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Financial Management — slice 6, Doctor compensation (spec 018, data-model §2.5,
 * task T092).
 *
 * Tables:
 *  - `compensation_agreements` — APPEND-ONLY versions per doctor
 *    (`UNIQUE (tenantId, staffId, effective_from)`): the optional monthly
 *    `periodic_amount` and `monthly_minimum`, the currency and where the version
 *    came from (MANUAL / MIGRATED / LEGACY_API).
 *  - `compensation_agreement_terms` — APPEND-ONLY per-version rules: one DEFAULT
 *    term and at most one SERVICE term per service; PERCENT (0–100) or
 *    FIXED_PER_LINE.
 *  - `compensation_entries` — APPEND-ONLY ledger of what a doctor earned: EARNED
 *    per visit service line, REFUND_DEDUCTION, PERIODIC, MINIMUM_TOPUP,
 *    ADJUSTMENT and OPENING_BALANCE, each with its snapshot and a
 *    `UNIQUE (tenantId, source_key)` that makes every writer idempotent.
 *  - `compensation_payouts` — REQUESTED → EXECUTED | REJECTED. A column-guard
 *    trigger lets only the decision columns change, forbids DELETE and forbids
 *    leaving a final state.
 *
 * Compensation go-live (Q4, R11): `compensation_tracking_started_at` is set to
 * the deploy instant for every existing tenant that has none. A visit completed
 * before it earns nothing and shows "not tracked"; the legacy commission summary
 * keeps answering for those dates. The data step (commission rules → version 1)
 * is the dry-run-reviewed script `migrate-commission-agreements` (T094).
 *
 * Permissions (five, guarded inserts) ship in the SAME migration as the
 * Compensation tab (CHK162): `compensation.read` and `.manage` and
 * `.payout.request` for the owner and manager, `.payout.execute` for the owner
 * only (FR-027), `compensation.read_own` for the doctor. The text and risk
 * levels match `rbac.constants.ts` / `permission-metadata.ts`.
 *
 * Idempotent. `down()` REFUSES once any agreement, entry or payout exists (they
 * are the record of what doctors are owed) unless
 * `FINANCE_MIGRATION_FORCE_DOWN=true`.
 */
export class Compensation1730185800000 implements MigrationInterface {
  name = 'Compensation1730185800000';

  private static readonly PERMISSIONS: ReadonlyArray<{
    slug: string;
    name: string;
    risk: string;
    description: string;
    roles: readonly string[];
  }> = [
    {
      slug: 'compensation.read',
      name: 'View doctor compensation',
      risk: 'high',
      description:
        'View every doctor’s compensation: agreements, earned entries, balances, statements and payouts.',
      roles: ['owner', 'manager'],
    },
    {
      slug: 'compensation.read_own',
      name: 'View own compensation',
      risk: 'low',
      description:
        'View the user’s own compensation statement, earnings and payout history.',
      roles: ['doctor'],
    },
    {
      slug: 'compensation.manage',
      name: 'Manage compensation agreements and adjustments',
      risk: 'high',
      description:
        'Create compensation agreement versions and record manual adjustments to a doctor’s balance.',
      roles: ['owner', 'manager'],
    },
    {
      slug: 'compensation.payout.request',
      name: 'Request doctor payouts',
      risk: 'medium',
      description:
        'Prepare a doctor payout request. It pays nothing until the Owner executes it.',
      roles: ['owner', 'manager'],
    },
    {
      slug: 'compensation.payout.execute',
      name: 'Execute doctor payouts',
      risk: 'high',
      description:
        'Approve and execute, or reject, doctor payout requests. Executing pays the doctor from a treasury account.',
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
    doctor: {
      name: 'Doctor',
      description:
        'Clinical staff who treat customers. Manages own appointments and schedule.',
    },
  };

  public async up(q: QueryRunner): Promise<void> {
    // ── 1. compensation_agreements (append-only versions) ─────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "compensation_agreements" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "staffId" uuid NOT NULL,
        "effective_from" date NOT NULL,
        "periodic_amount" numeric(14,2) NULL,
        "monthly_minimum" numeric(14,2) NULL,
        "currency" char(3) NOT NULL,
        "reason" text NULL,
        "source" varchar(12) NOT NULL DEFAULT 'MANUAL',
        "created_by_user_id" uuid NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_compensation_agreements" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_compensation_agreements_source"
          CHECK ("source" IN ('MANUAL','MIGRATED','LEGACY_API')),
        CONSTRAINT "CHK_compensation_agreements_amounts"
          CHECK (("periodic_amount" IS NULL OR "periodic_amount" >= 0)
             AND ("monthly_minimum" IS NULL OR "monthly_minimum" >= 0)),
        CONSTRAINT "FK_compensation_agreements_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_compensation_agreements_staff" FOREIGN KEY ("staffId")
          REFERENCES "staff_profiles"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_compensation_agreements_staff_from"
        ON "compensation_agreements" ("tenantId", "staffId", "effective_from")
    `);

    // ── 2. compensation_agreement_terms (append-only) ─────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "compensation_agreement_terms" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "agreementId" uuid NOT NULL,
        "scope" varchar(8) NOT NULL,
        "serviceId" uuid NULL,
        "kind" varchar(14) NOT NULL,
        "value" numeric(14,2) NOT NULL,
        CONSTRAINT "PK_compensation_agreement_terms" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_compensation_terms_scope"
          CHECK (("scope" = 'DEFAULT' AND "serviceId" IS NULL)
              OR ("scope" = 'SERVICE' AND "serviceId" IS NOT NULL)),
        CONSTRAINT "CHK_compensation_terms_kind"
          CHECK ("kind" IN ('PERCENT','FIXED_PER_LINE')),
        CONSTRAINT "CHK_compensation_terms_value"
          CHECK ("value" >= 0 AND ("kind" <> 'PERCENT' OR "value" <= 100)),
        CONSTRAINT "FK_compensation_terms_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_compensation_terms_agreement" FOREIGN KEY ("agreementId")
          REFERENCES "compensation_agreements"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_compensation_terms_service" FOREIGN KEY ("serviceId")
          REFERENCES "services"("id") ON DELETE RESTRICT
      )
    `);
    // One DEFAULT term and one term per service per version.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_compensation_terms_scope"
        ON "compensation_agreement_terms"
           ("agreementId", "scope", COALESCE("serviceId", '00000000-0000-0000-0000-000000000000'::uuid))
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_compensation_terms_agreement"
        ON "compensation_agreement_terms" ("tenantId", "agreementId")
    `);

    // ── 3. compensation_entries (append-only ledger) ──────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "compensation_entries" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "staffId" uuid NOT NULL,
        "branchId" uuid NULL,
        "kind" varchar(16) NOT NULL,
        "amount" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "earned_on" date NOT NULL,
        "original_earned_on" date NULL,
        "appointmentId" uuid NULL,
        "appointmentServiceId" uuid NULL,
        "refundId" uuid NULL,
        "agreementId" uuid NULL,
        "reverses_entry_id" uuid NULL,
        "period" char(7) NULL,
        "snapshot" jsonb NOT NULL,
        "source_key" varchar(140) NOT NULL,
        "created_by_user_id" uuid NULL,
        "reason" text NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_compensation_entries" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_compensation_entries_kind" CHECK ("kind" IN
          ('EARNED','REFUND_DEDUCTION','PERIODIC','MINIMUM_TOPUP','ADJUSTMENT','OPENING_BALANCE')),
        CONSTRAINT "CHK_compensation_entries_sign" CHECK (
          ("kind" = 'EARNED' AND "amount" >= 0)
          OR ("kind" = 'REFUND_DEDUCTION' AND "amount" < 0)
          OR ("kind" IN ('PERIODIC','MINIMUM_TOPUP') AND "amount" > 0)
          OR ("kind" IN ('ADJUSTMENT','OPENING_BALANCE') AND "amount" <> 0)),
        CONSTRAINT "CHK_compensation_entries_adjustment_reason"
          CHECK ("kind" <> 'ADJUSTMENT' OR ("reason" IS NOT NULL AND length(btrim("reason")) >= 3)),
        CONSTRAINT "FK_compensation_entries_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_compensation_entries_staff" FOREIGN KEY ("staffId")
          REFERENCES "staff_profiles"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_compensation_entries_agreement" FOREIGN KEY ("agreementId")
          REFERENCES "compensation_agreements"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_compensation_entries_reverses" FOREIGN KEY ("reverses_entry_id")
          REFERENCES "compensation_entries"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_compensation_entries_source_key"
        ON "compensation_entries" ("tenantId", "source_key")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_compensation_entries_staff_date"
        ON "compensation_entries" ("tenantId", "staffId", "earned_on")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_compensation_entries_branch_date"
        ON "compensation_entries" ("tenantId", "branchId", "earned_on")
        WHERE "branchId" IS NOT NULL
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_compensation_entries_appointment"
        ON "compensation_entries" ("tenantId", "appointmentId")
        WHERE "appointmentId" IS NOT NULL
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_compensation_entries_reverses"
        ON "compensation_entries" ("reverses_entry_id")
        WHERE "reverses_entry_id" IS NOT NULL
    `);

    // ── 4. compensation_payouts ───────────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "compensation_payouts" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "staffId" uuid NOT NULL,
        "amount" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "is_advance" boolean NOT NULL DEFAULT false,
        "status" varchar(10) NOT NULL DEFAULT 'REQUESTED',
        "treasuryAccountId" uuid NOT NULL,
        "treasuryMovementId" uuid NULL,
        "note" text NULL,
        "requested_by_user_id" uuid NULL,
        "executed_by_user_id" uuid NULL,
        "executed_at" timestamptz NULL,
        "decision_reason" text NULL,
        "idempotency_key" varchar(128) NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_compensation_payouts" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_compensation_payouts_amount" CHECK ("amount" > 0),
        CONSTRAINT "CHK_compensation_payouts_status"
          CHECK ("status" IN ('REQUESTED','EXECUTED','REJECTED')),
        CONSTRAINT "FK_compensation_payouts_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_compensation_payouts_staff" FOREIGN KEY ("staffId")
          REFERENCES "staff_profiles"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_compensation_payouts_account" FOREIGN KEY ("treasuryAccountId")
          REFERENCES "treasury_accounts"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_compensation_payouts_movement" FOREIGN KEY ("treasuryMovementId")
          REFERENCES "treasury_movements"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_compensation_payouts_idem"
        ON "compensation_payouts" ("tenantId", "idempotency_key")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_compensation_payouts_staff_status"
        ON "compensation_payouts" ("tenantId", "staffId", "status")
    `);

    // ── 5. immutability triggers (own functions: the foundation revert never
    //       depends on them) ───────────────────────────────────────────────
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_compensation_append_only() RETURNS trigger AS $func$
      BEGIN
        RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP;
      END;
      $func$ LANGUAGE plpgsql
    `);
    for (const table of [
      'compensation_agreements',
      'compensation_agreement_terms',
      'compensation_entries',
    ]) {
      await q.query(`DROP TRIGGER IF EXISTS ${table}_no_mutate ON "${table}"`);
      await q.query(`
        CREATE TRIGGER ${table}_no_mutate
        BEFORE UPDATE OR DELETE ON "${table}"
        FOR EACH ROW EXECUTE FUNCTION trg_compensation_append_only()
      `);
    }
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_compensation_payouts_guard() RETURNS trigger AS $func$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'compensation payouts cannot be deleted: reject the request instead';
        END IF;
        IF NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
           OR NEW."staffId" IS DISTINCT FROM OLD."staffId"
           OR NEW."amount" IS DISTINCT FROM OLD."amount"
           OR NEW."currency" IS DISTINCT FROM OLD."currency"
           OR NEW."is_advance" IS DISTINCT FROM OLD."is_advance"
           OR NEW."treasuryAccountId" IS DISTINCT FROM OLD."treasuryAccountId"
           OR NEW."requested_by_user_id" IS DISTINCT FROM OLD."requested_by_user_id"
           OR NEW."idempotency_key" IS DISTINCT FROM OLD."idempotency_key" THEN
          RAISE EXCEPTION 'compensation payouts are immutable: only the decision columns may change';
        END IF;
        IF OLD."status" <> 'REQUESTED' AND NEW."status" IS DISTINCT FROM OLD."status" THEN
          RAISE EXCEPTION 'a % payout cannot change status', OLD."status";
        END IF;
        RETURN NEW;
      END;
      $func$ LANGUAGE plpgsql
    `);
    await q.query(
      `DROP TRIGGER IF EXISTS compensation_payouts_guard ON "compensation_payouts"`,
    );
    await q.query(`
      CREATE TRIGGER compensation_payouts_guard
      BEFORE UPDATE OR DELETE ON "compensation_payouts"
      FOR EACH ROW EXECUTE FUNCTION trg_compensation_payouts_guard()
    `);

    // ── 6. compensation go-live (Q4, R11) ─────────────────────────────────
    await q.query(`
      UPDATE "tenant_finance_settings"
         SET "compensation_tracking_started_at" = now()
       WHERE "compensation_tracking_started_at" IS NULL
    `);

    // ── 7. permissions and grants ─────────────────────────────────────────
    for (const permission of Compensation1730185800000.PERMISSIONS) {
      await q.query(
        `INSERT INTO "permissions" ("name", "slug", "module", "description", "scope", "risk_level")
         VALUES ($1, $2, 'compensation', $3, 'tenant', $4)
         ON CONFLICT (slug) DO NOTHING`,
        [
          permission.name,
          permission.slug,
          permission.description,
          permission.risk,
        ],
      );
      for (const slug of permission.roles) {
        const role = Compensation1730185800000.ROLES[slug];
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
          `Compensation: ${permission.roles.length - written.c} grant(s) of ${permission.slug} were not written`,
        );
      }
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.FINANCE_MIGRATION_FORCE_DOWN !== 'true') {
      const [row] = (await q.query(
        `SELECT (SELECT COUNT(*) FROM "compensation_agreements")::int AS agreements,
                (SELECT COUNT(*) FROM "compensation_entries")::int AS entries,
                (SELECT COUNT(*) FROM "compensation_payouts")::int AS payouts`,
      )) as Array<{ agreements: number; entries: number; payouts: number }>;
      if (row.agreements + row.entries + row.payouts > 0) {
        throw new Error(
          `Compensation down refused: ${row.agreements} agreement(s), ${row.entries} entr(ies) and ${row.payouts} payout(s) ` +
            `exist and are the record of what doctors are owed. Set FINANCE_MIGRATION_FORCE_DOWN=true to override.`,
        );
      }
    }
    const slugs = Compensation1730185800000.PERMISSIONS.map((p) => p.slug);
    await q.query(
      `DELETE FROM "role_permissions"
        WHERE "permissionId" IN (SELECT id FROM "permissions" WHERE slug = ANY($1::text[]))`,
      [slugs],
    );
    await q.query(`DELETE FROM "permissions" WHERE slug = ANY($1::text[])`, [
      slugs,
    ]);
    await q.query(
      `UPDATE "tenant_finance_settings" SET "compensation_tracking_started_at" = NULL`,
    );
    for (const table of [
      'compensation_payouts',
      'compensation_entries',
      'compensation_agreement_terms',
      'compensation_agreements',
    ]) {
      await q.query(`DROP TABLE IF EXISTS "${table}"`);
    }
    await q.query(`DROP FUNCTION IF EXISTS trg_compensation_payouts_guard()`);
    await q.query(`DROP FUNCTION IF EXISTS trg_compensation_append_only()`);
  }
}
