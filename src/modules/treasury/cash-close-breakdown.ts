import type { EntityManager } from 'typeorm';

import { fromCents, toCents } from '../../common/utils/money.util';
import { queryCashFlowItems, type CashFlowLine } from './cash-position';
import type { TreasuryAccountRef } from './treasury-accounts';

/**
 * What the Daily cash close shows next to the expected amount, all read from the
 * treasury ledger (never typed in, never recomputed by the client):
 *
 *  - `collections`: what the box's branch collected on the business date, per
 *    payment method, in the order the invoice screens use (cash, then each card
 *    scheme, then bank transfer, then online). Cash is the cash box's own
 *    collection rows, so the cash line always equals the collection part of
 *    "cash in". Card, bank-transfer and online money is read from the bank and
 *    gateway-clearing rows of payments that belong to the box's branch: it is
 *    shown for reference and is never part of the cash position.
 *  - `cashOutItems`: every OUT row of the cash box on the date, grouped by
 *    category. They add up to `cashOut` exactly (one ledger, one filter), so a
 *    refund, an expense, a payout or a deposit paid out of the drawer is always
 *    visible, and money that never left the drawer cannot appear. The Cash shift
 *    shows the same lines for a shift (`queryCashFlowItems`).
 */

/** The invoice screens' order (PaymentEntry / split payment): cash, the card schemes, bank transfer, online. */
export const COLLECTION_METHOD_ORDER = [
  'cash',
  'card',
  'bank_transfer',
  'online',
] as const;
export type CollectionMethod = (typeof COLLECTION_METHOD_ORDER)[number];

/** `CARD_TYPES` of the invoice screens, in their order. */
export const CARD_TYPE_ORDER = ['mada', 'gcc', 'visa', 'mastercard'] as const;

export interface CollectionLine {
  method: CollectionMethod;
  amount: number;
  count: number;
  /** Card only: the amount per card scheme, every scheme listed (0 when unused). */
  cardTypes?: Array<{ cardType: string; amount: number; count: number }>;
}

export interface CashDayBreakdown {
  collections: CollectionLine[];
  cashOutItems: CashFlowLine[];
}

/**
 * Two indexed statements over the ledger for one cash box and business date.
 * `account` must be a CASH_BOX; its currency scopes the collections.
 */
export async function queryCashDayBreakdown(
  m: Pick<EntityManager, 'query'>,
  tenantId: string,
  account: Pick<TreasuryAccountRef, 'id' | 'branchId' | 'currency'>,
  date: string,
): Promise<CashDayBreakdown> {
  const [collectionRows, flow] = await Promise.all([
    m.query(
      `SELECT CASE
                WHEN p."gateway" <> 'counter' THEN 'online'
                WHEN mv."accountId" = $2 THEN 'cash'
                ELSE COALESCE(p."payment_method", 'card')
              END AS method,
              CASE WHEN p."gateway" = 'counter' AND p."payment_method" = 'card'
                   THEN p."card_type" END AS card_type,
              SUM(mv."amount") AS amount,
              COUNT(*)::int AS n
         FROM "treasury_movements" mv
         JOIN "treasury_accounts" a ON a."id" = mv."accountId"
         JOIN "payments" p ON p."id" = mv."source_id" AND p."tenantId" = mv."tenantId"
         LEFT JOIN "invoices" i ON i."id" = p."invoiceId"
         LEFT JOIN "appointments" ap ON ap."id" = p."appointmentId"
        WHERE mv."tenantId" = $1
          AND mv."source_type" = 'payment'
          AND mv."category" IN ('PATIENT_COLLECTION', 'GATEWAY_CAPTURE')
          AND mv."direction" = 'IN'
          AND mv."business_date" = $3::date
          AND mv."currency" = $4
          AND (
            mv."accountId" = $2
            OR (a."kind" <> 'CASH_BOX'
                AND COALESCE(p."branchId", i."branchId", ap."branchId") = $5)
          )
        GROUP BY 1, 2`,
      [tenantId, account.id, date, account.currency, account.branchId],
    ) as Promise<
      Array<{
        method: string;
        card_type: string | null;
        amount: string;
        n: number;
      }>
    >,
    queryCashFlowItems(m, tenantId, account.id, { businessDate: date }),
  ]);

  const collections: CollectionLine[] = COLLECTION_METHOD_ORDER.map(
    (method) => {
      const rows = collectionRows.filter((r) => r.method === method);
      const cents = rows.reduce((s, r) => s + toCents(r.amount), 0);
      const line: CollectionLine = {
        method,
        amount: fromCents(cents),
        count: rows.reduce((s, r) => s + r.n, 0),
      };
      if (method === 'card') {
        const known = new Set<string>(CARD_TYPE_ORDER);
        const types = [
          ...CARD_TYPE_ORDER,
          // A scheme outside today's list (older data) is still shown, never dropped.
          ...rows
            .map((r) => r.card_type ?? 'other')
            .filter((t) => !known.has(t))
            .filter((t, i, all) => all.indexOf(t) === i),
        ];
        line.cardTypes = types.map((cardType) => {
          const of = rows.filter((r) => (r.card_type ?? 'other') === cardType);
          return {
            cardType,
            amount: fromCents(of.reduce((s, r) => s + toCents(r.amount), 0)),
            count: of.reduce((s, r) => s + r.n, 0),
          };
        });
      }
      return line;
    },
  );

  return { collections, cashOutItems: flow.cashOutItems };
}
