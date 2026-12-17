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
  'cash_register_shifts',
  'cash_shift_variance_reasons',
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

/**
 * Every table of the NPHIES insurance integration (spec 020). Like the finance tables, retention may
 * never purge them ("retain, no purge", R-15): the retention periods are an open legal question
 * (OQ-LEG-02) and submitted transactions are the evidence of what was sent.
 */
export const NPHIES_TABLES: readonly string[] = [
  'insurance_coverages',
  'nphies_adjudication_items',
  'nphies_adjudications',
  'nphies_authorization_item_links',
  'nphies_authorization_items',
  'nphies_authorizations',
  'nphies_claim_diagnoses',
  'nphies_claim_items',
  'nphies_claims',
  'nphies_code_mappings',
  'nphies_code_systems',
  'nphies_codes',
  'nphies_communications',
  'nphies_eligibility_checks',
  'nphies_evidence_reencryptions',
  'nphies_exchange_evidence',
  'nphies_message_events',
  'nphies_messages',
  'nphies_payers',
  'nphies_payment_notices',
  'nphies_payment_reconciliations',
  'nphies_poll_runs',
  'nphies_practitioner_identities',
  'nphies_provider_credentials',
  'nphies_provider_profiles',
  'nphies_quarantine',
  'nphies_reconciliation_allocations',
  'nphies_supporting_info',
  'nphies_tenant_payers',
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
  { table: 'cash_register_shifts', trigger: 'cash_register_shifts_guard' },
  {
    table: 'cash_shift_variance_reasons',
    trigger: 'cash_shift_variance_reasons_no_mutate',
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
  // NPHIES (spec 020, T035 and T039): submitted snapshots, the exact message bytes and the
  // append-only message history. The same whole-clinic-removal rule applies to them.
  { table: 'nphies_claims', trigger: 'nphies_claims_snapshot_guard' },
  { table: 'nphies_claim_items', trigger: 'nphies_claim_items_snapshot_guard' },
  {
    table: 'nphies_claim_diagnoses',
    trigger: 'nphies_claim_diagnoses_snapshot_guard',
  },
  {
    table: 'nphies_supporting_info',
    trigger: 'nphies_supporting_info_snapshot_guard',
  },
  {
    table: 'nphies_authorizations',
    trigger: 'nphies_authorizations_snapshot_guard',
  },
  {
    table: 'nphies_authorization_items',
    trigger: 'nphies_authorization_items_snapshot_guard',
  },
  {
    table: 'nphies_exchange_evidence',
    trigger: 'nphies_exchange_evidence_no_mutate',
  },
  {
    table: 'nphies_evidence_reencryptions',
    trigger: 'nphies_evidence_reencryptions_no_mutate',
  },
  {
    table: 'nphies_message_events',
    trigger: 'nphies_message_events_no_mutate',
  },
];

/** The guards on NPHIES tables only, for work that removes no finance row. */
export const NPHIES_GUARD_TRIGGERS = FINANCE_GUARD_TRIGGERS.filter((g) =>
  NPHIES_TABLES.includes(g.table),
);

/** Thrown when a retention target names a finance table. */
export function assertNoFinanceRetentionTarget(table: string): void {
  if (FINANCE_TABLES.includes(table)) {
    throw new Error(
      `Retention may never purge finance table "${table}" (spec 018 FR-083): financial history is append-only.`,
    );
  }
  if (NPHIES_TABLES.includes(table)) {
    throw new Error(
      `Retention may never purge NPHIES table "${table}" (spec 020, R-15): retain, no purge (FR-083).`,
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
 *
 * Switching a trigger locks its table against writers until the transaction
 * ends. `guards` narrows the switch (and so the locks) to the tables `fn`
 * actually removes rows from; whole-clinic removals use the default, all.
 */
export async function withFinanceGuardsOff<T>(
  db: Queryable,
  fn: () => Promise<T>,
  guards: typeof FINANCE_GUARD_TRIGGERS = FINANCE_GUARD_TRIGGERS,
): Promise<T> {
  // SIA-10: only the table owner may switch a trigger. Say so plainly, before any
  // change, if this runs with the runtime role instead of the migration credentials.
  await assertCanSwitchGuardTriggers(
    db,
    guards.map((g) => g.table),
  );
  for (const { table, trigger } of guards) {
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
  for (const { table, trigger } of guards) {
    await db.query(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);
  }
  const result = await fn();
  for (const { table, trigger } of guards) {
    await db.query(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
  }
  return result;
}
