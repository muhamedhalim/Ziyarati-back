import type { EntityManager } from 'typeorm';

import { fromCents, toCents } from '../../common/utils/money.util';
import type {
  TreasuryCategory,
  TreasuryDirection,
} from '../../entities/Finance/TreasuryMovement';

/**
 * What a cash drawer SHOULD hold, and what moved through it: the ONE implementation
 * behind the Daily cash close (a business date) and the Cash shift (a register
 * shift). Everything is read from the treasury ledger of the cash box, so card,
 * bank-transfer and gateway money — which lives in bank and clearing accounts —
 * can never be part of it, and each event counts once (`UNIQUE (tenantId,
 * source_key)`).
 *
 *   expected = opening + cash in − cash out
 */
export interface CashPosition {
  openingCents: number;
  cashInCents: number;
  cashOutCents: number;
  expectedCents: number;
}

/** The only place the expected-cash formula is written (a database CHECK repeats it). */
export function cashPositionOf(
  openingCents: number,
  cashInCents: number,
  cashOutCents: number,
): CashPosition {
  return {
    openingCents,
    cashInCents,
    cashOutCents,
    expectedCents: openingCents + cashInCents - cashOutCents,
  };
}

/**
 * The position of a cash box at the end of `date` (FR-039b): the balance before the
 * day (`opening`) plus its cash in minus its cash out. One indexed statement. A
 * pending (unapproved) difference is not a movement, so it is not counted; a later
 * close starts from the approved count because the difference posts on the day it
 * corrects.
 */
export async function queryCashPosition(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  accountId: string,
  date: string,
): Promise<CashPosition> {
  const [row] = (await m.query(
    `SELECT COALESCE(SUM(CASE WHEN "direction" = 'IN' THEN "amount" ELSE -"amount" END)
                     FILTER (WHERE "business_date" < $3::date), 0) AS opening,
            COALESCE(SUM("amount") FILTER (WHERE "business_date" = $3::date AND "direction" = 'IN'), 0) AS cash_in,
            COALESCE(SUM("amount") FILTER (WHERE "business_date" = $3::date AND "direction" = 'OUT'), 0) AS cash_out
       FROM "treasury_movements"
      WHERE "tenantId" = $1 AND "accountId" = $2 AND "business_date" <= $3::date`,
    [tenantId, accountId, date],
  )) as Array<{ opening: string; cash_in: string; cash_out: string }>;
  return cashPositionOf(
    toCents(row.opening),
    toCents(row.cash_in),
    toCents(row.cash_out),
  );
}

/**
 * The position of a register shift: the counted opening plus the cash in minus the
 * cash out of every movement stamped with the shift (one indexed statement,
 * `IDX_treasury_movements_shift`).
 */
export async function queryShiftPosition(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  shiftId: string,
  openingCents: number,
): Promise<CashPosition> {
  const [row] = (await m.query(
    `SELECT COALESCE(SUM("amount") FILTER (WHERE "direction" = 'IN'), 0) AS cash_in,
            COALESCE(SUM("amount") FILTER (WHERE "direction" = 'OUT'), 0) AS cash_out
       FROM "treasury_movements"
      WHERE "tenantId" = $1 AND "shiftId" = $2`,
    [tenantId, shiftId],
  )) as Array<{ cash_in: string; cash_out: string }>;
  return cashPositionOf(
    openingCents,
    toCents(row.cash_in),
    toCents(row.cash_out),
  );
}

// ───────────────────────── what moved, by reason ─────────────────────────── //

/** The order cash-out reasons are listed in: the physical outflows first, record corrections last. */
export const CASH_OUT_CATEGORY_ORDER: readonly TreasuryCategory[] = [
  'PATIENT_REFUND',
  'EXPENSE_PAYMENT',
  'COMPENSATION_PAYOUT',
  'TRANSFER',
  'ADJUSTMENT',
  'CASH_CLOSE_DIFFERENCE',
  'REVERSAL',
];

/** The same for cash in. */
export const CASH_IN_CATEGORY_ORDER: readonly TreasuryCategory[] = [
  'PATIENT_COLLECTION',
  'EXPENSE_REFUND',
  'TRANSFER',
  'OPENING_BALANCE',
  'ADJUSTMENT',
  'CASH_CLOSE_DIFFERENCE',
  'REVERSAL',
];

export interface CashFlowLine {
  category: TreasuryCategory;
  amount: number;
  count: number;
}

export interface CashFlowItems {
  /** Adds up to the position's cash in. */
  cashInItems: CashFlowLine[];
  /** Adds up to the position's cash out. */
  cashOutItems: CashFlowLine[];
}

/** Which rows of the cash box: one business date, or one register shift. */
export type CashFlowWindow = { businessDate: string } | { shiftId: string };

// Whole statements are assembled from constants only, so nothing decided at run
// time is ever spliced into SQL text (see sql-interpolation-guard.spec.ts).
const CASH_FLOW_SELECT_SQL = `SELECT "direction", "category", SUM("amount") AS amount, COUNT(*)::int AS n
       FROM "treasury_movements"
      WHERE "tenantId" = $1 AND "accountId" = $2`;
const CASH_FLOW_GROUP_SQL = `GROUP BY "direction", "category"`;
const CASH_FLOW_BY_DATE_SQL = `${CASH_FLOW_SELECT_SQL} AND "business_date" = $3::date ${CASH_FLOW_GROUP_SQL}`;
const CASH_FLOW_BY_SHIFT_SQL = `${CASH_FLOW_SELECT_SQL} AND "shiftId" = $3::uuid ${CASH_FLOW_GROUP_SQL}`;

const rank = (order: readonly string[], v: string) => {
  const i = order.indexOf(v);
  return i === -1 ? order.length : i;
};

/**
 * The cash box's movements grouped by direction and category, with the SAME filter
 * as the position of that window, so the lines always add up to its cash in and
 * cash out.
 */
export async function queryCashFlowItems(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  accountId: string,
  window: CashFlowWindow,
): Promise<CashFlowItems> {
  const [sql, windowValue] =
    'businessDate' in window
      ? [CASH_FLOW_BY_DATE_SQL, window.businessDate]
      : [CASH_FLOW_BY_SHIFT_SQL, window.shiftId];
  const rows = (await m.query(sql, [
    tenantId,
    accountId,
    windowValue,
  ])) as Array<{
    direction: TreasuryDirection;
    category: TreasuryCategory;
    amount: string;
    n: number;
  }>;
  const lines = (
    direction: TreasuryDirection,
    order: readonly TreasuryCategory[],
  ): CashFlowLine[] =>
    rows
      .filter((r) => r.direction === direction)
      .map((r) => ({
        category: r.category,
        amount: fromCents(toCents(r.amount)),
        count: r.n,
      }))
      .sort((a, b) => rank(order, a.category) - rank(order, b.category));
  return {
    cashInItems: lines('IN', CASH_IN_CATEGORY_ORDER),
    cashOutItems: lines('OUT', CASH_OUT_CATEGORY_ORDER),
  };
}
