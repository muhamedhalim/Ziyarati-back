import { Logger } from '@nestjs/common';
import { MigrationInterface, QueryRunner } from 'typeorm';
import {
  PHONE_BACKFILL_TARGETS,
  classifyLegacyPhone,
  maskPhone,
  type PhoneBackfillOutcome,
} from '../common/utils/phone-backfill.util';

/**
 * Rewrites stored phone numbers to canonical E.164 (`+966512345678`).
 *
 * WHY. Phones were stored exactly as typed — `0512345678`, `+966 51 234 5678`,
 * `966512345678` (WhatsApp ids) — and every feature that compared them (same-
 * patient lookup, WhatsApp matching, outbound sends) re-guessed the format. The
 * API now accepts and returns E.164 only; this brings the rows already stored
 * in line. Rules: `common/utils/phone-backfill.util.ts` (`classifyLegacyPhone`).
 *
 * WHAT IT TOUCHES. customers.phone, users.phone, patients.phone,
 * branches.phone / whatsapp_phone, tenants.contact_phone,
 * customer_profiles.emergency_contact_phone, contact_leads.phone. Soft-deleted
 * rows included. `updated_at` is deliberately NOT bumped: this is a format
 * change, not an edit by anyone.
 *
 * SAFETY.
 *  - A value that does not parse as a real number is LEFT EXACTLY AS IT IS and
 *    recorded as `unparsed` — never blanked, truncated or guessed at. The
 *    frontend asks the user to re-enter such a value the next time it is edited.
 *  - National numbers (no `+`, no country) are read as SAUDI, the product's
 *    default. A non-Saudi national number stored that way would be mis-assigned
 *    or reported `unparsed`; the dry run exists so this is reviewed first.
 *  - Every changed value is snapshotted in `phone_e164_backfill_log`
 *    (old → new, per table/column/row). `down()` restores from it, and only
 *    where the row still holds the value this migration wrote.
 *  - Idempotent: canonical values are `unchanged`; a re-run converts nothing
 *    new, and the log keeps the ORIGINAL old value (ON CONFLICT DO NOTHING).
 *  - Each UPDATE is guarded by the value that was read, so a row a user edited
 *    meanwhile is skipped, not overwritten.
 *  - Batched (keyset on id) so no statement or lock is large. The migration
 *    runner uses one transaction per migration, so a failure rolls everything
 *    back.
 *  - customers has no UNIQUE (tenantId, phone) any more
 *    (1730059000000-CrmCustomerSoftDeleteAwareUniqueness), so two spellings of
 *    one number collapsing to the same E.164 cannot conflict.
 *  - Logs print counts and MASKED samples only — phone numbers are personal
 *    data.
 *
 * DRY RUN (required before the real run). Set `PHONE_BACKFILL_DRY_RUN=true`:
 * the migration reads, classifies and prints the report, writes NOTHING, then
 * throws on purpose so it is not recorded as applied (the runner exits
 * non-zero — expected). Unset the variable to apply. Review the `unparsed` and
 * per-column counts first.
 *
 * ROLLOUT ORDER. Deploy the tolerant backend, run the dry run, run this
 * migration, then deploy the strict frontend.
 *
 * The snapshot table is intentionally kept after `up()`; drop it in a later
 * release once the backfill is trusted:  DROP TABLE phone_e164_backfill_log;
 */
const BATCH = 2000;
const LOG_TABLE = 'phone_e164_backfill_log';
const SAMPLE_LIMIT = 10;
const UNPARSED_LINE_LIMIT = 50;

type Tally = Record<PhoneBackfillOutcome, number> & { missing?: boolean };

export class NormalizePhonesToE1641730150000000 implements MigrationInterface {
  name = 'NormalizePhonesToE1641730150000000';
  private readonly logger = new Logger('NormalizePhonesToE164');

  public async up(q: QueryRunner): Promise<void> {
    const dryRun = process.env.PHONE_BACKFILL_DRY_RUN === 'true';

    if (!dryRun) {
      await q.query(`
        CREATE TABLE IF NOT EXISTS "${LOG_TABLE}" (
          "table_name"  character varying(64)  NOT NULL,
          "column_name" character varying(64)  NOT NULL,
          "row_id"      uuid                   NOT NULL,
          "old_value"   text                   NOT NULL,
          "new_value"   text,
          "outcome"     character varying(16)  NOT NULL,
          "created_at"  timestamptz            NOT NULL DEFAULT now(),
          CONSTRAINT "PK_${LOG_TABLE}" PRIMARY KEY ("table_name", "column_name", "row_id"),
          CONSTRAINT "CHK_${LOG_TABLE}_outcome" CHECK ("outcome" IN ('converted','unparsed'))
        )
      `);
    }

    const report: string[] = [];
    for (const { table, column } of PHONE_BACKFILL_TARGETS) {
      const lines: string[] = [];
      const tally = await this.backfillColumn(q, table, column, dryRun, lines);
      const label = `${table}.${column}`;
      report.push(
        tally.missing
          ? `${label}: column not present, skipped`
          : `${label}: converted=${tally.converted} unchanged=${tally.unchanged} unparsed=${tally.unparsed} empty=${tally.empty}`,
        ...lines,
      );
    }
    this.logger.log(
      `${dryRun ? 'DRY RUN — nothing written. ' : ''}Phone E.164 backfill report:\n` +
        report.join('\n'),
    );

    if (dryRun) {
      throw new Error(
        'PHONE_BACKFILL_DRY_RUN complete: the report above is what would change. ' +
          'Nothing was written and the migration was NOT recorded. ' +
          'Unset PHONE_BACKFILL_DRY_RUN to apply it.',
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    const hasLog = await q.query(`SELECT to_regclass($1) AS t`, [LOG_TABLE]);
    if (!hasLog[0]?.t) return;
    for (const { table, column } of PHONE_BACKFILL_TARGETS) {
      if (!(await this.columnExists(q, table, column))) continue;
      // Only where the row still holds exactly what this migration wrote.
      await q.query(
        `UPDATE "${table}" AS t
            SET "${column}" = l."old_value"
           FROM "${LOG_TABLE}" l
          WHERE l."table_name" = $1 AND l."column_name" = $2
            AND l."outcome" = 'converted'
            AND t."id" = l."row_id"
            AND t."${column}" = l."new_value"`,
        [table, column],
      );
    }
    await q.query(`DROP TABLE IF EXISTS "${LOG_TABLE}"`);
  }

  private async columnExists(
    q: QueryRunner,
    table: string,
    column: string,
  ): Promise<boolean> {
    const rows = await q.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
      [table, column],
    );
    return rows.length > 0;
  }

  private async backfillColumn(
    q: QueryRunner,
    table: string,
    column: string,
    dryRun: boolean,
    report: string[],
  ): Promise<Tally> {
    const tally: Tally = { converted: 0, unchanged: 0, unparsed: 0, empty: 0 };
    if (!(await this.columnExists(q, table, column))) {
      tally.missing = true;
      return tally;
    }

    let lastId: string | null = null;
    let samples = 0;
    for (;;) {
      const rows: { id: string; value: string | null }[] = await q.query(
        `SELECT "id"::text AS id, "${column}" AS value
           FROM "${table}"
          WHERE ($1::uuid IS NULL OR "id" > $1::uuid)
            AND "${column}" IS NOT NULL
          ORDER BY "id"
          LIMIT ${BATCH}`,
        [lastId],
      );
      if (rows.length === 0) break;
      lastId = rows[rows.length - 1].id;

      const upd = {
        ids: [] as string[],
        old: [] as string[],
        next: [] as string[],
      };
      const bad = { ids: [] as string[], old: [] as string[] };
      for (const row of rows) {
        const r = classifyLegacyPhone(row.value);
        tally[r.outcome]++;
        if (r.outcome === 'converted') {
          upd.ids.push(row.id);
          upd.old.push(row.value as string);
          upd.next.push(r.value as string);
          if (samples < SAMPLE_LIMIT) {
            samples++;
            report.push(
              `  e.g. ${table}.${column} ${row.id.slice(0, 8)}: ${maskPhone(row.value)} -> ${maskPhone(r.value)}`,
            );
          }
        } else if (r.outcome === 'unparsed') {
          bad.ids.push(row.id);
          bad.old.push(row.value as string);
          if (tally.unparsed <= UNPARSED_LINE_LIMIT) {
            report.push(`  UNPARSED ${row.id}: ${maskPhone(row.value)}`);
          } else if (tally.unparsed === UNPARSED_LINE_LIMIT + 1) {
            report.push(
              `  …more unparsed rows; all are listed in "${LOG_TABLE}" (outcome = 'unparsed')`,
            );
          }
        }
      }
      if (dryRun) continue;

      if (upd.ids.length > 0) {
        // Snapshot first, then change — both in the migration's transaction.
        await q.query(
          `INSERT INTO "${LOG_TABLE}" ("table_name","column_name","row_id","old_value","new_value","outcome")
           SELECT $1, $2, v.id, v.o, v.n, 'converted'
             FROM unnest($3::uuid[], $4::text[], $5::text[]) AS v(id, o, n)
           ON CONFLICT DO NOTHING`,
          [table, column, upd.ids, upd.old, upd.next],
        );
        await q.query(
          `UPDATE "${table}" AS t
              SET "${column}" = v.n
             FROM unnest($1::uuid[], $2::text[], $3::text[]) AS v(id, o, n)
            WHERE t."id" = v.id AND t."${column}" = v.o`,
          [upd.ids, upd.old, upd.next],
        );
      }
      if (bad.ids.length > 0) {
        await q.query(
          `INSERT INTO "${LOG_TABLE}" ("table_name","column_name","row_id","old_value","new_value","outcome")
           SELECT $1, $2, v.id, v.o, NULL, 'unparsed'
             FROM unnest($3::uuid[], $4::text[]) AS v(id, o)
           ON CONFLICT DO NOTHING`,
          [table, column, bad.ids, bad.old],
        );
      }
    }
    return tally;
  }
}
