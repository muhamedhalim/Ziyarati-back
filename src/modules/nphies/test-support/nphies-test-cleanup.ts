import type { DataSource, EntityManager } from 'typeorm';

import { withFinanceGuardsOff } from '../../data-governance/finance-immutable-tables';

/**
 * Test-only helper for the NPHIES `*.real-data.spec.ts` files.
 *
 * Submitted NPHIES rows are immutable by design (T035, T039), so a spec cannot clean up its synthetic
 * rows with a plain DELETE. This does it the way a whole-clinic removal does: inside ONE transaction,
 * through the transaction-scoped `withFinanceGuardsOff` switch, which re-enables every guard before
 * the commit. Only ever run it against rows the spec itself created.
 */
export async function removeSyntheticNphiesRows(
  ds: DataSource,
  work: (m: EntityManager) => Promise<void>,
): Promise<void> {
  await ds.transaction(async (m) => {
    await withFinanceGuardsOff(m, async () => {
      await work(m);
    });
  });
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
