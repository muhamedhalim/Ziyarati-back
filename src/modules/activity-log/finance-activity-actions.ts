/**
 * Financial Management activity actions (spec 018, FR-065 / plan §9).
 *
 * The clinic activity feed is a post-commit, best-effort MIRROR of the
 * authoritative in-transaction trail (`finance_state_transitions`, FR-086). An
 * action is only ever surfaced when it is on the allow-list
 * (`activity-allowlist.ts`), and the allow-list spec requires every listed
 * action to have a writer. Finance actions ship slice by slice, so each is
 * tagged with the release slice that introduces its writer, and only the
 * RELEASED slices' actions are allow-listed:
 *
 *   when a slice ships, raise `RELEASED_FINANCE_SLICE` to its number in the
 *   same change that adds its writers.
 *
 * Permission changes use the existing RBAC audit and have no action here.
 * `before`/`after` carry ids, statuses and amounts only — never payee bank
 * details or patient data (NFR-004).
 */
export const FINANCE_ACTIVITY_ACTION_SLICES = {
  // Slice 2 — revenue and receivables
  'invoice.voided': 2,
  // Slice 3 — treasury and finance settings
  'finance.treasury.transfer': 3,
  'finance.treasury.adjustment.proposed': 3,
  'finance.treasury.adjustment.approved': 3,
  'finance.treasury.adjustment.rejected': 3,
  'finance.treasury.opening_balance': 3,
  'finance.treasury.matched': 3,
  'finance.treasury.unmatched': 3,
  'finance.settings.updated': 3,
  // Slice 4 — expenses
  'finance.expense.created': 4,
  'finance.expense.voided': 4,
  'finance.expense.reversed': 4,
  'finance.expense.paid': 4,
  'finance.expense.category.changed': 4,
  'finance.expense.recurring_rule.changed': 4,
  // Slice 5 — daily cash close
  'finance.cash_close.submitted': 5,
  'finance.cash_close.approved': 5,
  'finance.cash_close.rejected': 5,
  // Cash register shifts (front-desk drawer sessions, `treasury/cash-shift.service.ts`).
  // Ship on top of slice 7, so they carry the released slice.
  'finance.cash_shift.opened': 7,
  'finance.cash_shift.closed': 7,
  'finance.cash_shift.variance_recorded': 7,
  'finance.cash_shift.variance_approved': 7,
  'finance.cash_shift.variance_rejected': 7,
  // Slice 6 — doctor compensation
  'finance.compensation.agreement.created': 6,
  'finance.compensation.adjustment': 6,
  'finance.compensation.payout.requested': 6,
  'finance.compensation.payout.executed': 6,
  'finance.compensation.payout.rejected': 6,
  'finance.compensation.opening_balance': 6,
  // Slice 7 — month close
  'finance.period.closed': 7,
  'finance.period.reopened': 7,
} as const;

export type FinanceActivityAction = keyof typeof FINANCE_ACTIVITY_ACTION_SLICES;

/**
 * Highest finance release slice whose writers are in the code. Slice 1
 * (foundation) writes no activity action; slice 2 writes `invoice.voided`
 * (`InvoiceService.voidInvoice`); slice 3 the treasury and settings actions;
 * slice 4 the expense actions (`expenses/*.service.ts`); slice 5 the cash-close actions
 * (`treasury/cash-closing.service.ts`); slice 6 the compensation actions
 * (`staff/compensation/*.service.ts`); slice 7 the month-close actions
 * (`finance-periods/finance-periods.service.ts`). Raise this with each slice.
 */
export const RELEASED_FINANCE_SLICE = 7;

/** Every finance action, released or not (the FR-065 list). */
export const ALL_FINANCE_ACTIVITY_ACTIONS = Object.keys(
  FINANCE_ACTIVITY_ACTION_SLICES,
) as FinanceActivityAction[];

/** The finance actions whose writers have shipped — these are allow-listed. */
export const RELEASED_FINANCE_ACTIVITY_ACTIONS: readonly FinanceActivityAction[] =
  ALL_FINANCE_ACTIVITY_ACTIONS.filter(
    (action) =>
      FINANCE_ACTIVITY_ACTION_SLICES[action] <= RELEASED_FINANCE_SLICE,
  );

/**
 * Key set on `after` when an approver or executor approved their own item
 * (OD-16, FR-066). The activity projection exposes key NAMES only, so this key
 * is what lets the feed show a "self-approved" badge without exposing values.
 */
export const SELF_APPROVED_KEY = 'selfApproved' as const;
