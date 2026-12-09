import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Saudi time (Asia/Riyadh) becomes the ONE business zone of the platform.
 *
 * WHY. `branches.timezone`, `tenants.default_timezone` and the per-appointment
 * `booked_timezone` snapshot are the inputs every wall-clock decision reads
 * (working hours, "today", slot grids, confirmations, reminders). Rows still
 * holding `UTC` (the pre-2026 column default, see 1730001200000 and
 * 1730181000000, which deliberately left existing rows alone) make the same
 * appointment read three hours apart depending on which of the three a screen
 * resolves first, and show "(UTC)" to patients. The write paths now accept only
 * Asia/Riyadh, so the stored values must agree with them.
 *
 * WHAT CHANGES. Only those three zone LABEL columns. No `timestamptz` value is
 * touched: `appointments.start_at` / `end_at` are absolute instants and keep
 * exactly the instant they hold, so nothing is "shifted by three hours" here.
 * The only visible effect is that an instant on a former-UTC branch is now SHOWN
 * as its true Saudi wall time.
 *
 * WHAT IT DOES NOT DECIDE. An appointment created on a UTC branch from a
 * zone-less input was stored as UTC wall clock — its instant may be three hours
 * later than the clinic meant. That cannot be told apart from a correct booking
 * by looking at the row, so those instants are NOT rewritten; they are listed
 * in `timezone_normalization_audit` (with their old zone) for a person to
 * review. See docs/timezone-saudi-standard.md.
 *
 * REVERSIBLE. Every changed row's previous value is written to
 * `timezone_normalization_audit` first; `down()` restores exactly those values.
 */
export class PlatformTimeZoneNormalize1730191500000 implements MigrationInterface {
  name = 'PlatformTimeZoneNormalize1730191500000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "timezone_normalization_audit" (
        "id" bigserial PRIMARY KEY,
        "table_name" varchar(64) NOT NULL,
        "row_id" uuid NOT NULL,
        "column_name" varchar(64) NOT NULL,
        "old_value" varchar(64),
        "new_value" varchar(64) NOT NULL,
        "start_at" timestamptz,
        "normalized_at" timestamptz NOT NULL DEFAULT now()
      )`);

    // 1) Record, then rewrite, each zone label that is not Asia/Riyadh.
    await q.query(`
      INSERT INTO "timezone_normalization_audit" (table_name, row_id, column_name, old_value, new_value)
      SELECT 'branches', id, 'timezone', timezone, 'Asia/Riyadh'
        FROM "branches" WHERE timezone IS DISTINCT FROM 'Asia/Riyadh'`);
    await q.query(`
      INSERT INTO "timezone_normalization_audit" (table_name, row_id, column_name, old_value, new_value)
      SELECT 'tenants', id, 'default_timezone', default_timezone, 'Asia/Riyadh'
        FROM "tenants" WHERE default_timezone IS DISTINCT FROM 'Asia/Riyadh'`);
    // A NULL snapshot is left NULL (read time already resolves it to the branch).
    await q.query(`
      INSERT INTO "timezone_normalization_audit" (table_name, row_id, column_name, old_value, new_value, start_at)
      SELECT 'appointments', id, 'booked_timezone', booked_timezone, 'Asia/Riyadh', start_at
        FROM "appointments"
       WHERE booked_timezone IS NOT NULL AND booked_timezone <> 'Asia/Riyadh'`);

    // 2) Review list, not a rewrite: appointments whose BRANCH was not on Saudi
    //    time. Their instants are kept as stored (see header).
    await q.query(`
      INSERT INTO "timezone_normalization_audit" (table_name, row_id, column_name, old_value, new_value, start_at)
      SELECT 'appointments', a.id, 'REVIEW_branch_zone', b.timezone, 'Asia/Riyadh', a.start_at
        FROM "appointments" a
        JOIN "branches" b ON b.id = a."branchId"
       WHERE b.timezone IS DISTINCT FROM 'Asia/Riyadh'`);

    await q.query(
      `UPDATE "branches" SET timezone = 'Asia/Riyadh' WHERE timezone IS DISTINCT FROM 'Asia/Riyadh'`,
    );
    await q.query(
      `UPDATE "tenants" SET default_timezone = 'Asia/Riyadh' WHERE default_timezone IS DISTINCT FROM 'Asia/Riyadh'`,
    );
    await q.query(
      `UPDATE "appointments" SET booked_timezone = 'Asia/Riyadh'
        WHERE booked_timezone IS NOT NULL AND booked_timezone <> 'Asia/Riyadh'`,
    );

    await q.query(
      `ALTER TABLE "branches" ALTER COLUMN "timezone" SET DEFAULT 'Asia/Riyadh'`,
    );
    await q.query(
      `ALTER TABLE "tenants" ALTER COLUMN "default_timezone" SET DEFAULT 'Asia/Riyadh'`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`
      UPDATE "branches" b SET timezone = a.old_value
        FROM "timezone_normalization_audit" a
       WHERE a.table_name = 'branches' AND a.column_name = 'timezone' AND a.row_id = b.id`);
    await q.query(`
      UPDATE "tenants" t SET default_timezone = a.old_value
        FROM "timezone_normalization_audit" a
       WHERE a.table_name = 'tenants' AND a.column_name = 'default_timezone' AND a.row_id = t.id`);
    await q.query(`
      UPDATE "appointments" p SET booked_timezone = a.old_value
        FROM "timezone_normalization_audit" a
       WHERE a.table_name = 'appointments' AND a.column_name = 'booked_timezone' AND a.row_id = p.id`);
    await q.query(`DROP TABLE IF EXISTS "timezone_normalization_audit"`);
  }
}
