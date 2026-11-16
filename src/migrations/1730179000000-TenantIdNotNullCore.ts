import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * GAP-03 (gap audit 2026-11-16) — the tenant column of the core tenant-owned
 * tables was created nullable by the baseline migration and never tightened, so
 * the database accepted an appointment, invoice, payment or clinical entry that
 * belongs to nobody. Such a row is invisible to every tenant-scoped query and
 * leaks to any query that forgets its predicate.
 *
 * SCOPE. Only tables whose rows are meaningless without a clinic: appointments
 * and their children, customers and their children, the payment/invoice ledger
 * and the clinical record. Deliberately NOT here: tables that legitimately hold
 * platform-level rows with no tenant (audit_logs, roles, notification_templates,
 * whatsapp_webhooks that could not be routed, api_logs, email_logs, ...).
 *
 * SAFETY (the rules of the P0.7 tenant-FK work apply: never repair data, never
 * block a deploy on data):
 *  - A table that already has a NULL tenant row is SKIPPED with a loud log line
 *    and the row count. Nothing is deleted, merged or rewritten; deciding what
 *    those rows are is a business decision.
 *  - The table is never scanned under a long ACCESS EXCLUSIVE lock. A CHECK is
 *    added NOT VALID (instant), validated (SHARE UPDATE EXCLUSIVE, writes keep
 *    flowing), and only then is SET NOT NULL applied, which PostgreSQL 12+ does
 *    without a scan because the validated CHECK proves it. That is why this
 *    migration runs outside a transaction (`transaction = false`): inside one,
 *    the lock from ADD CONSTRAINT would be held through the validation scan.
 *  - `lock_timeout` keeps a busy table from stalling the deploy: if the brief
 *    lock cannot be had in 5 s the table is skipped, and the migration can be
 *    run again (every step is idempotent).
 *  - Rolling deploy: the previous image keeps running against this schema, and
 *    every writer of these tables already sets the tenant, so it is unaffected.
 *
 * The result is logged per table (`tightened` / `already` / `skipped`). A
 * skipped table is not an error; it is a finding for an operator.
 */

/** Tables where a row without a tenant is always a bug. */
export const TENANT_NOT_NULL_CORE_TABLES = [
  'appointments',
  'appointment_history',
  'appointment_status_logs',
  'appointment_notes',
  'appointment_services',
  'appointment_cancellations',
  'appointment_reschedules',
  'customers',
  'customer_profiles',
  'customer_notes',
  'customer_addresses',
  'invoices',
  'invoice_items',
  'payments',
  'payment_links',
  'refunds',
  'transactions',
  'settlements',
  'clinical_encounters',
  'clinical_entries',
  'clinical_entry_revisions',
  'clinical_access_logs',
] as const;

const LOCK_TIMEOUT = '5s';

export class TenantIdNotNullCore1730179000000 implements MigrationInterface {
  name = 'TenantIdNotNullCore1730179000000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    // contract-phase: GAP-03 — tightens tenantId to NOT NULL on tables whose every writer already sets it; additive for the previous image, guarded against existing NULL rows.
    const tightened: string[] = [];
    const skipped: string[] = [];

    await q.query(`SET lock_timeout = '${LOCK_TIMEOUT}'`);
    try {
      for (const table of TENANT_NOT_NULL_CORE_TABLES) {
        const column = await this.tenantColumn(q, table);
        if (!column) {
          skipped.push(`${table} (table or tenant column not found)`);
          continue;
        }
        if (column.nullable === false) continue; // already NOT NULL

        const [{ n }] = await q.query(
          `SELECT count(*)::int AS n FROM "${table}" WHERE "${column.name}" IS NULL`,
        );
        if (n > 0) {
          skipped.push(`${table} (${n} row(s) with a NULL ${column.name})`);
          continue;
        }

        const check = `CHK_${table}_tenant_nn`;
        try {
          await q.query(`ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "${check}"`);
          await q.query(
            `ALTER TABLE "${table}" ADD CONSTRAINT "${check}" CHECK ("${column.name}" IS NOT NULL) NOT VALID`,
          );
          await q.query(`ALTER TABLE "${table}" VALIDATE CONSTRAINT "${check}"`);
          await q.query(
            `ALTER TABLE "${table}" ALTER COLUMN "${column.name}" SET NOT NULL`,
          );
          tightened.push(table);
        } catch (err) {
          skipped.push(`${table} (${(err as Error).message})`);
        } finally {
          // Best effort: the CHECK is redundant once the column is NOT NULL, and a
          // leftover NOT VALID one must not linger on a table we skipped.
          try {
            await q.query(
              `ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "${check}"`,
            );
          } catch {
            /* the next run drops it first */
          }
        }
      }
    } finally {
      await q.query('RESET lock_timeout');
    }

    console.log(
      `[TenantIdNotNullCore] tightened: ${tightened.length ? tightened.join(', ') : '(none)'}`,
    );
    if (skipped.length > 0) {
      console.warn(
        `[TenantIdNotNullCore] SKIPPED, tenant column still nullable — needs an operator decision, nothing was changed: ${skipped.join('; ')}`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const table of TENANT_NOT_NULL_CORE_TABLES) {
      const column = await this.tenantColumn(q, table);
      if (!column || column.nullable) continue;
      await q.query(
        `ALTER TABLE "${table}" ALTER COLUMN "${column.name}" DROP NOT NULL`,
      );
    }
  }

  private async tenantColumn(
    q: QueryRunner,
    table: string,
  ): Promise<{ name: string; nullable: boolean } | null> {
    const rows: Array<{ column_name: string; is_nullable: string }> =
      await q.query(
        `SELECT column_name, is_nullable FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1
            AND column_name IN ('tenantId', 'tenant_id')
          LIMIT 1`,
        [table],
      );
    if (rows.length === 0) return null;
    return {
      name: rows[0].column_name,
      nullable: rows[0].is_nullable === 'YES',
    };
  }
}
