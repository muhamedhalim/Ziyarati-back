import type { DataSource, EntityManager } from 'typeorm';

import {
  NPHIES_GUARD_TRIGGERS,
  withFinanceGuardsOff,
} from '../../data-governance/finance-immutable-tables';

/** Postgres SQLSTATE `deadlock_detected`. */
const DEADLOCK_DETECTED = '40P01';
const CLEANUP_ATTEMPTS = 5;

/**
 * Test-only helper for the NPHIES `*.real-data.spec.ts` files.
 *
 * Submitted NPHIES rows are immutable by design (T035, T039), so a spec cannot clean up its synthetic
 * rows with a plain DELETE. This does it the way a whole-clinic removal does: inside ONE transaction,
 * through the transaction-scoped `withFinanceGuardsOff` switch, which re-enables every guard before
 * the commit. Only ever run it against rows the spec itself created.
 *
 * Only the NPHIES guards are switched. Switching the finance ones too locked finance tables under the
 * finance specs running in parallel and deadlocked THEIR transactions (CI run 47780878150).
 *
 * Switching a trigger takes a table lock, and other database specs run in parallel on the same tables, so
 * Postgres can pick this transaction as a deadlock victim. It is rolled back whole, so it is simply run again.
 * Giving up is not an option: rows (and the evidence data key) left behind fail every later NPHIES suite.
 * Only deadlocks are retried, a bounded number of times.
 */
export async function removeSyntheticNphiesRows(
  ds: DataSource,
  work: (m: EntityManager) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await ds.transaction(async (m) => {
        await withFinanceGuardsOff(
          m,
          async () => {
            await work(m);
          },
          NPHIES_GUARD_TRIGGERS,
        );
      });
      return;
    } catch (err) {
      const { code } = err as { code?: string };
      if (code !== DEADLOCK_DETECTED || attempt >= CLEANUP_ATTEMPTS) throw err;
      await new Promise((resolve) => setTimeout(resolve, attempt * 100));
    }
  }
}

/** Deletes the given tenants' rows from `tables`, in the order given (children first). */
export async function deleteTenantRows(
  m: EntityManager,
  tables: readonly string[],
  tenantIds: readonly string[],
): Promise<void> {
  for (const table of tables) {
    await m.query(`DELETE FROM "${table}" WHERE "tenantId" = ANY($1)`, [
      tenantIds,
    ]);
  }
}
