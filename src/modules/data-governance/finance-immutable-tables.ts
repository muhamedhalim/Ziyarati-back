/**
 * Financial Management tables (spec 018, FR-083) and the triggers that make
 * their history append-only.
 *
 * Two rules live here so no retention or reset tool re-derives them:
 *
 *  1. RETENTION sweeps never touch a finance table. `assertNoFinanceRetentionTarget`
 *     is called by `RetentionService` for every configured target, and
 *     `retention.spec.ts` checks the real target list against `FINANCE_TABLES`.
 *  2. The only paths that may delete finance rows are whole-clinic removals
 *     (the demo-data reset and tenant offboarding). They do it through the
 *     transaction-scoped trigger switch `withFinanceGuardsOff`, the same
 *     mechanism the payment ledger already uses: DISABLE inside the
 *     transaction, ENABLE before commit, everything rolled back on failure.
 *     Production tenants are never reached by either tool without an explicit,
 *     confirmed operator action.
 */

import { assertCanSwitchGuardTriggers } from '../../config/schema-ddl-policy';

/** Every table owned by the finance feature. */
export const FINANCE_TABLES: readonly string[] = [
  'cash_closing_submissions',
  'cash_closings',
  'compensation_agreement_terms',
  'compensation_agreements',
  'compensation_entries',
  'compensation_payouts',
  'consultation_sale_lines',
  'expense_allocations',
  'expense_categories',
  'expense_payments',
  'expenses',
  'finance_state_transitions',
  'financial_periods',
  'recurring_expense_rules',
  'tenant_finance_settings',
  'treasury_accounts',
  'treasury_adjustments',
  'treasury_movement_matches',
  'treasury_movements',
];

/** Triggers that refuse UPDATE/DELETE on append-only or column-guarded finance tables. */
export const FINANCE_GUARD_TRIGGERS: ReadonlyArray<{
  table: string;
  trigger: string;
}> = [
  {
    table: 'finance_state_transitions',
    trigger: 'finance_state_transitions_no_mutate',
  },
  { table: 'treasury_movements', trigger: 'treasury_movements_no_mutate' },
  { table: 'expenses', trigger: 'expenses_column_guard' },
  { table: 'expense_allocations', trigger: 'expense_allocations_no_mutate' },
  { table: 'expense_payments', trigger: 'expense_payments_no_mutate' },
  {
    table: 'cash_closing_submissions',
    trigger: 'cash_closing_submissions_no_mutate',
  },
  {
    table: 'compensation_agreements',
    trigger: 'compensation_agreements_no_mutate',
  },
  {
    table: 'compensation_agreement_terms',
    trigger: 'compensation_agreement_terms_no_mutate',
  },
  { table: 'compensation_entries', trigger: 'compensation_entries_no_mutate' },
  { table: 'compensation_payouts', trigger: 'compensation_payouts_guard' },
  {
    table: 'consultation_sale_lines',
    trigger: 'consultation_sale_lines_guard',
  },
];

/** Thrown when a retention target names a finance table. */
export function assertNoFinanceRetentionTarget(table: string): void {
  if (FINANCE_TABLES.includes(table)) {
    throw new Error(
      `Retention may never purge finance table "${table}" (spec 018 FR-083): financial history is append-only.`,
    );
  }
}

interface Queryable {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

/**
 * Runs `fn` with the finance guard triggers disabled. MUST be called inside an
 * open transaction: the DDL is transactional, so a failure restores the guards,
 * and they are re-enabled before this returns, ahead of the caller's COMMIT.
 * Refuses when an expected trigger is missing (the schema is not what this
 * code was written against).
 */
export async function withFinanceGuardsOff<T>(
  db: Queryable,
  fn: () => Promise<T>,
): Promise<T> {
  // SIA-10: only the table owner may switch a trigger. Say so plainly, before any
  // change, if this runs with the runtime role instead of the migration credentials.
  await assertCanSwitchGuardTriggers(
    db,
    FINANCE_GUARD_TRIGGERS.map((g) => g.table),
  );
  for (const { table, trigger } of FINANCE_GUARD_TRIGGERS) {
    const found = (await db.query(
      `SELECT 1 FROM pg_trigger WHERE tgname = $1 AND tgrelid = $2::regclass AND NOT tgisinternal`,
      [trigger, table],
    )) as unknown[];
    if (found.length === 0) {
      throw new Error(
        `Expected finance guard trigger "${trigger}" on "${table}" was not found; refusing to proceed.`,
      );
    }
  }
  for (const { table, trigger } of FINANCE_GUARD_TRIGGERS) {
    await db.query(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);
  }
  const result = await fn();
  for (const { table, trigger } of FINANCE_GUARD_TRIGGERS) {
    await db.query(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
  }
  return result;
}
