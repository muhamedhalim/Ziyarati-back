/**
 * Seed values for the finance tables (spec 018), shared by the row-by-row
 * integration proofs (tenant offboarding, demo data reset). The generic
 * `PgFactory` placeholders violate the finance CHECK constraints, so these
 * tables get real values, and the parents that constrain their children are
 * created first.
 */
import type { World } from './pg-factory';

export const FINANCE_SPECIFIC: Record<string, Record<string, unknown>> = {
  treasury_accounts: { kind: 'BANK', currency: 'SAR', name: 'Bank' },
  expense_categories: { name: 'Rent' },
  expenses: { allocation: 'SHARED' },
  cash_closing_submissions: { difference: 0 },
  // An OPEN shift (the column default): CHK_cash_register_shifts_shape requires every
  // closing field to be NULL, but a `connected` world fills the optional closer FK.
  cash_register_shifts: {
    closed_by_user_id: null,
    variance_decided_by_user_id: null,
  },
  compensation_agreement_terms: {
    kind: 'PERCENT',
    scope: 'DEFAULT',
    serviceId: null,
  },
  recurring_expense_rules: {
    allocation: 'SHARED',
    frequency: 'MONTHLY',
    day_of_period: 1,
    status: 'ACTIVE',
  },
  treasury_movements: {
    direction: 'IN',
    amount: 1,
    currency: 'SAR',
    category: 'PATIENT_COLLECTION',
    source_type: 'payment',
  },
  compensation_entries: { kind: 'EARNED' },
  financial_periods: { period: '2026-01', status: 'CLOSED', snapshot: {} },
};

/**
 * Tables `seedFinanceParents` already fills, which the generic seeding loop must skip: a cash box
 * holds only ONE open shift, so a second generic row would be refused.
 */
export const FINANCE_SEEDED_TABLES: ReadonlySet<string> = new Set([
  'cash_register_shifts',
]);

/** Create the finance parents (a bank account has no branch; a category needs a name). */
export async function seedFinanceParents(w: World): Promise<void> {
  await w.make('treasury_accounts', FINANCE_SPECIFIC.treasury_accounts);
  await w.make('expense_categories', FINANCE_SPECIFIC.expense_categories);
  await w.make(
    'recurring_expense_rules',
    FINANCE_SPECIFIC.recurring_expense_rules,
  );
  // Before the movement: its optional `shiftId` would otherwise create the shift
  // implicitly, without the override above.
  await w.make('cash_register_shifts', FINANCE_SPECIFIC.cash_register_shifts);
  await w.make('treasury_movements', FINANCE_SPECIFIC.treasury_movements);
  await w.make('cash_closings', { latest_submission_id: null });
}
