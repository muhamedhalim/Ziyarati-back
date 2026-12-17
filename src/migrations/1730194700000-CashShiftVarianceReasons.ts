import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cash register shift variance: the itemised reasons of a shortage or surplus and
 * their approval (extends `1730191300000-CashRegisterShifts`).
 *
 *  - `cash_shift_variance_reasons` — APPEND-ONLY lines (amount + reason) that add up
 *    to the absolute variance of the shift. One `round` per recording: a rejected
 *    explanation is kept and the next one is a new round.
 *  - `cash_register_shifts."variance_*"` — where the explanation stands:
 *    NONE (open, or closed with no variance) / PENDING → APPROVED, or PENDING →
 *    REJECTED → (new round) PENDING. The decision posts NO treasury movement: the
 *    daily cash close is the one place a counted difference reaches the ledger.
 *  - The shift guard trigger still freezes every figure of a CLOSED shift; only the
 *    `variance_*` fields may move, and only along the transitions above.
 *
 * Existing shifts closed with a variance had ONE note for the whole difference: it
 * becomes round 1 (the full amount with that note) and waits for approval.
 *
 * No permission is added: recording follows `cash_shift.operate` / `cash_shift.manage`
 * and approving follows `treasury.adjust.approve`, exactly like the daily cash close.
 *
 * Idempotent. `down()` refuses once a reason exists unless `FINANCE_MIGRATION_FORCE_DOWN=true`.
 */
export class CashShiftVarianceReasons1730194700000 implements MigrationInterface {
  name = 'CashShiftVarianceReasons1730194700000';

  public async up(q: QueryRunner): Promise<void> {
    // ── 1. the decision fields on the shift ───────────────────────────────
    await q.query(`
      ALTER TABLE "cash_register_shifts"
        ADD COLUMN IF NOT EXISTS "variance_status" varchar(10) NOT NULL DEFAULT 'NONE',
        ADD COLUMN IF NOT EXISTS "variance_round" integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "variance_decided_by_user_id" uuid NULL,
        ADD COLUMN IF NOT EXISTS "variance_decided_at" timestamptz NULL,
        ADD COLUMN IF NOT EXISTS "variance_decision_reason" text NULL
    `);
    await q.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_cash_register_shifts_variance_decided_by') THEN
          ALTER TABLE "cash_register_shifts" ADD CONSTRAINT "FK_cash_register_shifts_variance_decided_by"
            FOREIGN KEY ("variance_decided_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;
        END IF;
      END $$
    `);

    // ── 2. the reason lines ───────────────────────────────────────────────
    await q.query(`
      CREATE TABLE IF NOT EXISTS "cash_shift_variance_reasons" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "shiftId" uuid NOT NULL,
        "round" integer NOT NULL,
        "position" integer NOT NULL,
        "amount" numeric(14,2) NOT NULL,
        "reason" text NOT NULL,
        "recorded_by_user_id" uuid NOT NULL,
        "recorded_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_cash_shift_variance_reasons" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_cash_shift_variance_reasons_amount" CHECK ("amount" > 0),
        CONSTRAINT "CHK_cash_shift_variance_reasons_order" CHECK ("round" >= 1 AND "position" >= 1),
        CONSTRAINT "FK_cash_shift_variance_reasons_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_cash_shift_variance_reasons_shift" FOREIGN KEY ("shiftId")
          REFERENCES "cash_register_shifts"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_cash_shift_variance_reasons_recorded_by" FOREIGN KEY ("recorded_by_user_id")
          REFERENCES "users"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_cash_shift_variance_reasons_line"
        ON "cash_shift_variance_reasons" ("tenantId", "shiftId", "round", "position")
    `);
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_cash_shift_variance_reasons_append_only() RETURNS trigger AS $func$
      BEGIN
        RAISE EXCEPTION 'cash_shift_variance_reasons is append-only: % is not permitted', TG_OP;
      END;
      $func$ LANGUAGE plpgsql
    `);
    await q.query(
      `DROP TRIGGER IF EXISTS cash_shift_variance_reasons_no_mutate ON "cash_shift_variance_reasons"`,
    );
    await q.query(`
      CREATE TRIGGER cash_shift_variance_reasons_no_mutate
      BEFORE UPDATE OR DELETE ON "cash_shift_variance_reasons"
      FOR EACH ROW EXECUTE FUNCTION trg_cash_shift_variance_reasons_append_only()
    `);

    // ── 3. shifts already closed with a variance ──────────────────────────
    // The old guard refuses any change to a CLOSED shift, so it is off for this one
    // statement; a failure rolls the whole migration back with the trigger on.
    await q.query(
      `DROP TRIGGER IF EXISTS cash_register_shifts_guard ON "cash_register_shifts"`,
    );
    await q.query(`
      INSERT INTO "cash_shift_variance_reasons"
        ("tenantId", "shiftId", "round", "position", "amount", "reason", "recorded_by_user_id", "recorded_at")
      SELECT s."tenantId", s."id", 1, 1, ABS(s."difference"), COALESCE(NULLIF(btrim(s."closing_note"), ''), '-'),
             s."closed_by_user_id", s."closed_at"
        FROM "cash_register_shifts" s
       WHERE s."status" = 'CLOSED' AND s."difference" <> 0 AND s."variance_status" = 'NONE'
      ON CONFLICT DO NOTHING
    `);
    await q.query(`
      UPDATE "cash_register_shifts" SET "variance_status" = 'PENDING', "variance_round" = 1
       WHERE "status" = 'CLOSED' AND "difference" <> 0 AND "variance_status" = 'NONE'
    `);
    await q.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CHK_cash_register_shifts_variance') THEN
          ALTER TABLE "cash_register_shifts" ADD CONSTRAINT "CHK_cash_register_shifts_variance" CHECK (
            ("variance_status" = 'NONE' AND COALESCE("difference", 0) = 0 AND "variance_round" = 0
               AND "variance_decided_at" IS NULL AND "variance_decided_by_user_id" IS NULL)
            OR
            ("variance_status" = 'PENDING' AND "difference" <> 0 AND "variance_round" >= 1
               AND "variance_decided_at" IS NULL AND "variance_decided_by_user_id" IS NULL)
            OR
            ("variance_status" IN ('APPROVED','REJECTED') AND "difference" <> 0 AND "variance_round" >= 1
               AND "variance_decided_at" IS NOT NULL AND "variance_decided_by_user_id" IS NOT NULL)
          );
        END IF;
      END $$
    `);

    // ── 4. the guard: a closed shift stays frozen except its variance decision ──
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_cash_register_shifts_guard() RETURNS trigger AS $func$
      DECLARE
        movable text[] := ARRAY['variance_status','variance_round','variance_decided_by_user_id',
                                'variance_decided_at','variance_decision_reason','version','updated_at'];
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'cash_register_shifts: DELETE is not permitted';
        END IF;
        IF OLD."status" = 'CLOSED' THEN
          IF (to_jsonb(NEW) - movable) IS DISTINCT FROM (to_jsonb(OLD) - movable) THEN
            RAISE EXCEPTION 'cash_register_shifts: a closed shift cannot be changed';
          END IF;
          IF NOT (
            (OLD."variance_status" = 'PENDING' AND NEW."variance_status" IN ('APPROVED','REJECTED')
               AND NEW."variance_round" = OLD."variance_round")
            OR
            (OLD."variance_status" = 'REJECTED' AND NEW."variance_status" = 'PENDING'
               AND NEW."variance_round" = OLD."variance_round" + 1)
          ) THEN
            RAISE EXCEPTION 'cash_register_shifts: a closed shift cannot be changed (variance % to %)',
              OLD."variance_status", NEW."variance_status";
          END IF;
          RETURN NEW;
        END IF;
        ${OPENING_GUARD}
        RETURN NEW;
      END;
      $func$ LANGUAGE plpgsql
    `);
    await q.query(CREATE_SHIFT_GUARD);
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.FINANCE_MIGRATION_FORCE_DOWN !== 'true') {
      const [row] = (await q.query(
        `SELECT COUNT(*)::int AS c FROM "cash_shift_variance_reasons"`,
      )) as Array<{ c: number }>;
      if (row.c > 0) {
        throw new Error(
          `CashShiftVarianceReasons down refused: ${row.c} variance reason(s) exist and are an audit record. ` +
            `Set FINANCE_MIGRATION_FORCE_DOWN=true to override.`,
        );
      }
    }
    await q.query(`DROP TABLE IF EXISTS "cash_shift_variance_reasons"`);
    await q.query(
      `DROP FUNCTION IF EXISTS trg_cash_shift_variance_reasons_append_only()`,
    );
    // Dropping the columns also drops the CHECK and the FK built on them.
    await q.query(`
      ALTER TABLE "cash_register_shifts"
        DROP CONSTRAINT IF EXISTS "CHK_cash_register_shifts_variance",
        DROP COLUMN IF EXISTS "variance_status",
        DROP COLUMN IF EXISTS "variance_round",
        DROP COLUMN IF EXISTS "variance_decided_by_user_id",
        DROP COLUMN IF EXISTS "variance_decided_at",
        DROP COLUMN IF EXISTS "variance_decision_reason"
    `);
    // The guard exactly as 1730191300000 created it.
    await q.query(`
      CREATE OR REPLACE FUNCTION trg_cash_register_shifts_guard() RETURNS trigger AS $func$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'cash_register_shifts: DELETE is not permitted';
        END IF;
        IF OLD."status" = 'CLOSED' THEN
          RAISE EXCEPTION 'cash_register_shifts: a closed shift cannot be changed';
        END IF;
        ${OPENING_GUARD}
        RETURN NEW;
      END;
      $func$ LANGUAGE plpgsql
    `);
  }
}

/** The opening of a shift never changes (unchanged from 1730191300000). */
const OPENING_GUARD = `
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
        END IF;`;

const CREATE_SHIFT_GUARD = `
      CREATE TRIGGER cash_register_shifts_guard
      BEFORE UPDATE OR DELETE ON "cash_register_shifts"
      FOR EACH ROW EXECUTE FUNCTION trg_cash_register_shifts_guard()`;
