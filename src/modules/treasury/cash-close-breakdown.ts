import type { EntityManager } from 'typeorm';

import {
  COLLECTION_CARD_TYPE_SQL,
  COLLECTION_METHOD_SQL,
  COUNTER_COLLECTION_METHODS,
  toCollections,
  type CollectionRow,
  type Collections,
} from '../payments/collection-methods';
import { queryCashFlowItems, type CashFlowLine } from './cash-position';
import type { TreasuryAccountRef } from './treasury-accounts';

/**
 * What the Daily cash close and the Cash shift show next to the expected amount,
 * all read from the treasury ledger (never typed in, never recomputed by the
 * client):
 *
 *  - `collections` / `collectedTotal`: what the branch collected per payment
 *    method, and in total, before refunds. Cash is the cash box's own collection
 *    rows, so the cash line always equals the collection part of "cash in". Card,
 *    bank-transfer and online money is read from the bank and gateway-clearing
 *    rows of payments that belong to the box's branch: it is never part of the
 *    cash position. One ledger row per payment, so nothing counts twice.
 *  - `cashOutItems`: every OUT row of the cash box on the date, grouped by
 *    category. They add up to `cashOut` exactly (one ledger, one filter), so a
 *    refund, an expense, a payout or a deposit paid out of the drawer is always
 *    visible, and money that never left the drawer cannot appear. The Cash shift
 *    shows the same lines for a shift (`queryCashFlowItems`).
 */

/**
 * The branch that took a payment `p` (with its invoice `i` and visit `ap`). A
 * hand-made invoice has no branch, and a card payment on one used to be stored
 * without any, so it was missing from every branch's close. Such a row is placed by
 * the cash box that took the cash part of the same mixed payment, or by the
 * clinic's only branch. Otherwise its branch is unknown and stays unknown.
 */
const COLLECTION_BRANCH_SQL = `COALESCE(p."branchId", i."branchId", ap."branchId",
    (SELECT sa."branchId"
       FROM "payments" sp
       JOIN "treasury_movements" sm ON sm."tenantId" = sp."tenantId"
        AND sm."source_key" = 'payment:' || sp."id" || ':collect'
       JOIN "treasury_accounts" sa ON sa."id" = sm."accountId" AND sa."kind" = 'CASH_BOX'
      WHERE sp."tenantId" = p."tenantId" AND sp."split_group_id" = p."split_group_id"
      LIMIT 1),
    (SELECT (array_agg(b."id"))[1] FROM "branches" b
      WHERE b."tenantId" = p."tenantId" HAVING COUNT(*) = 1))`;

const DAY_COLLECTIONS_SQL = `SELECT w.idx::int AS idx,
        ${COLLECTION_METHOD_SQL} AS method,
        ${COLLECTION_CARD_TYPE_SQL} AS card_type,
        SUM(mv."amount") AS amount,
        COUNT(*)::int AS n
   FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::date[])
        WITH ORDINALITY AS w(account_id, branch_id, currency, day, idx)
   JOIN "treasury_movements" mv ON mv."tenantId" = $1
    AND mv."business_date" = w.day
    AND mv."currency" = w.currency
    AND mv."source_type" = 'payment'
    AND mv."category" IN ('PATIENT_COLLECTION', 'GATEWAY_CAPTURE')
    AND mv."direction" = 'IN'
   JOIN "treasury_accounts" a ON a."id" = mv."accountId"
   JOIN "payments" p ON p."id" = mv."source_id" AND p."tenantId" = mv."tenantId"
   LEFT JOIN "invoices" i ON i."id" = p."invoiceId"
   LEFT JOIN "appointments" ap ON ap."id" = p."appointmentId"
  WHERE mv."accountId" = w.account_id
     OR (a."kind" <> 'CASH_BOX' AND ${COLLECTION_BRANCH_SQL} = w.branch_id)
  GROUP BY 1, 2, 3`;

/** One cash box on one business date. */
export interface CashDay {
  accountId: string;
  branchId: string | null;
  currency: string;
  date: string;
}

/** What each cash box's branch collected on its business date, in the order asked (one statement). */
export async function queryDayCollections(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  days: readonly CashDay[],
): Promise<Collections[]> {
  if (days.length === 0) return [];
  const rows = (await m.query(DAY_COLLECTIONS_SQL, [
    tenantId,
    days.map((d) => d.accountId),
    days.map((d) => d.branchId),
    days.map((d) => d.currency),
    days.map((d) => d.date),
  ])) as Array<CollectionRow & { idx: number }>;
  return days.map((_, i) => toCollections(rows.filter((r) => r.idx === i + 1)));
}

/**
 * A shift owns the cash stamped with it, and the card / bank-transfer money its
 * branch took at the counter while it was open. The ledger stamps only cash boxes,
 * and a branch has one cash box per currency with at most one open shift, so a
 * payment falls inside one shift at most. Online money is not taken at a register.
 */
const SHIFT_COLLECTIONS_SQL = `SELECT x.shift_id, x.method, x.card_type,
        SUM(x.amount) AS amount, COUNT(*)::int AS n
   FROM (
     SELECT mv."shiftId" AS shift_id, 'cash' AS method, NULL::text AS card_type, mv."amount" AS amount
       FROM "treasury_movements" mv
      WHERE mv."tenantId" = $1 AND mv."shiftId" = ANY($2::uuid[])
        AND mv."category" = 'PATIENT_COLLECTION' AND mv."direction" = 'IN'
     UNION ALL
     SELECT s."id", ${COLLECTION_METHOD_SQL}, ${COLLECTION_CARD_TYPE_SQL}, mv."amount"
       FROM "cash_register_shifts" s
       JOIN "treasury_accounts" box ON box."id" = s."accountId"
       JOIN "treasury_movements" mv ON mv."tenantId" = s."tenantId"
        AND mv."occurred_at" >= s."opened_at"
        AND mv."occurred_at" < COALESCE(s."closed_at", 'infinity')
        AND mv."currency" = box."currency"
        AND mv."source_type" = 'payment'
        AND mv."category" = 'PATIENT_COLLECTION'
        AND mv."direction" = 'IN'
       JOIN "treasury_accounts" a ON a."id" = mv."accountId" AND a."kind" <> 'CASH_BOX'
       JOIN "payments" p ON p."id" = mv."source_id" AND p."tenantId" = mv."tenantId"
       LEFT JOIN "invoices" i ON i."id" = p."invoiceId"
       LEFT JOIN "appointments" ap ON ap."id" = p."appointmentId"
      WHERE s."tenantId" = $1 AND s."id" = ANY($2::uuid[])
        AND ${COLLECTION_BRANCH_SQL} = s."branchId"
   ) x
  GROUP BY 1, 2, 3`;

/** What each shift collected per payment method (one statement for a whole page of shifts). */
export async function queryShiftCollections(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  shiftIds: readonly string[],
): Promise<Map<string, Collections>> {
  if (shiftIds.length === 0) return new Map();
  const rows = (await m.query(SHIFT_COLLECTIONS_SQL, [
    tenantId,
    [...shiftIds],
  ])) as Array<CollectionRow & { shift_id: string }>;
  return new Map(
    shiftIds.map((id) => [
      id,
      toCollections(
        rows.filter((r) => r.shift_id === id),
        COUNTER_COLLECTION_METHODS,
      ),
    ]),
  );
}

export interface CashDayBreakdown extends Collections {
  cashOutItems: CashFlowLine[];
}

/** The collections and cash outflows of one cash box and business date. */
export async function queryCashDayBreakdown(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  account: Pick<TreasuryAccountRef, 'id' | 'branchId' | 'currency'>,
  date: string,
): Promise<CashDayBreakdown> {
  const [[collections], flow] = await Promise.all([
    queryDayCollections(m, tenantId, [
      {
        accountId: account.id,
        branchId: account.branchId,
        currency: account.currency,
        date,
      },
    ]),
    queryCashFlowItems(m, tenantId, account.id, { businessDate: date }),
  ]);
  return { ...collections, cashOutItems: flow.cashOutItems };
}
