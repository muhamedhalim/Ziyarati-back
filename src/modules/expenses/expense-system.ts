import type { EntityManager } from 'typeorm';

import { fromCents } from '../../common/utils/money.util';
import { allocateLargestRemainder } from '../../common/utils/money.util';
import { scheduleFinanceCacheBust } from '../finance-periods/finance-cache-bust';
import { recordTransition } from '../finance-periods/finance-transitions';
import {
  asDateOnly,
  insertExpense,
  newId,
  paymentProcessingFeesCategoryId,
  syncExpenseBalance,
  type AllocationPlan,
  type AllocationRow,
} from './expense-core';

/**
 * The payout-fee system expense (spec 018, FR-016, T078): when a gateway payout
 * reaches PAID, the fees withheld from it (settlement gross − net) are counted
 * as ONE operating expense under "payment processing fees", dated to the
 * payout. Called by the payout mirror in the SAME transaction as the treasury
 * movements, and by the catch-up script.
 *
 * The expense's payment is LINKED to the existing fee movement
 * (`settlement:{id}:fee`, written by `recordPayoutMovements`) — it never writes
 * a second one. Idempotent: the expense is keyed `payout:{settlement}:fee`, so a
 * re-imported payout or a later fee correction never counts the fee twice.
 * Nothing is written when treasury did not record the fee movement (the payout
 * pre-dates treasury tracking, or the fee is zero).
 */

export interface PayoutFeeExpenseInput {
  tenantId: string;
  settlementId: string;
  /** Payments the payout settled — their recorded fees attribute the fee to branches (T13). */
  paymentIds: ReadonlyArray<string>;
}

export interface PayoutFeeExpenseResult {
  expenseId: string;
  created: boolean;
  amountCents: number;
}

/**
 * Splits `feeCents` by each settled payment's recorded fees, per branch. A
 * branch gets the fees recorded on ITS payments; whatever is left (fees the
 * payments do not account for, or payments with no branch) is the unattributed
 * row. When the recorded fees exceed the fee, they are scaled down by largest
 * remainder, so the rows always add up to the fee exactly. Pure.
 */
export function attributePayoutFee(
  feeCents: number,
  recorded: ReadonlyArray<{ branchId: string | null; feeCents: number }>,
): AllocationRow[] {
  const byBranch = new Map<string, number>();
  let unattributed = 0;
  for (const r of recorded) {
    if (r.feeCents <= 0) continue;
    if (r.branchId) {
      byBranch.set(r.branchId, (byBranch.get(r.branchId) ?? 0) + r.feeCents);
    } else {
      unattributed += r.feeCents;
    }
  }
  const total = [...byBranch.values()].reduce((s, v) => s + v, 0) + unattributed;
  if (total === 0) return [{ branchId: null, amountCents: feeCents }];

  if (total <= feeCents) {
    const rows: AllocationRow[] = [...byBranch.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([branchId, amountCents]) => ({ branchId, amountCents }));
    const remainder = feeCents - (total - unattributed);
    if (remainder > 0) rows.push({ branchId: null, amountCents: remainder });
    return rows;
  }
  // The recorded fees overshoot: scale every share down so the rows sum to the fee.
  const keys: Array<string | null> = [...byBranch.keys()].sort();
  const weights = keys.map((k) => byBranch.get(k as string) as number);
  if (unattributed > 0) {
    keys.push(null);
    weights.push(unattributed);
  }
  const parts = allocateLargestRemainder(feeCents, weights);
  return keys
    .map((branchId, i) => ({ branchId, amountCents: parts[i] }))
    .filter((r) => r.amountCents > 0);
}

export async function recordPayoutFeeExpense(
  m: EntityManager,
  a: PayoutFeeExpenseInput,
): Promise<PayoutFeeExpenseResult | null> {
  const [movement] = (await m.query(
    `SELECT "id", "accountId", "amount", "business_date", "original_business_date", "currency"
       FROM "treasury_movements" WHERE "tenantId" = $1 AND "source_key" = $2`,
    [a.tenantId, `settlement:${a.settlementId}:fee`],
  )) as Array<{
    id: string;
    accountId: string;
    amount: string;
    business_date: string | Date;
    original_business_date: string | Date | null;
    currency: string;
  }>;
  if (!movement) return null;
  const feeCents = Math.round(Number(movement.amount) * 100);

  const recorded = a.paymentIds.length
    ? ((await m.query(
        `SELECT COALESCE(p."branchId", ap."branchId") AS branch_id,
                SUM(ROUND((p."gateway_fee" + p."platform_fee") * 100))::bigint AS fee_cents
           FROM "payments" p
           LEFT JOIN "appointments" ap ON ap."id" = p."appointmentId"
          WHERE p."tenantId" = $1 AND p."id" = ANY($2::uuid[])
          GROUP BY 1`,
        [a.tenantId, [...a.paymentIds]],
      )) as Array<{ branch_id: string | null; fee_cents: string }>)
    : [];
  const rows = attributePayoutFee(
    feeCents,
    recorded.map((r) => ({ branchId: r.branch_id, feeCents: Number(r.fee_cents) })),
  );
  const plan: AllocationPlan =
    rows.length === 1 && rows[0].branchId
      ? { mode: 'BRANCH', branchId: rows[0].branchId, rows }
      : { mode: 'SHARED', branchId: null, rows };

  const categoryId = await paymentProcessingFeesCategoryId(m, a.tenantId);
  const businessDate = asDateOnly(movement.business_date) as string;
  const inserted = await insertExpense(m, {
    tenantId: a.tenantId,
    categoryId,
    amountCents: feeCents,
    currency: movement.currency.trim(),
    // Dated to the payout — as the treasury movement was, including any period-lock shift.
    incurredOn: businessDate,
    originalIncurredOn: asDateOnly(movement.original_business_date),
    payee: 'Payment gateway',
    description: 'Gateway payout fees',
    plan,
    source: 'SYSTEM',
    sourceKey: `payout:${a.settlementId}:fee`,
    createdByUserId: null,
  });
  if (!inserted.created) {
    return { expenseId: inserted.id, created: false, amountCents: feeCents };
  }

  // The payment is the existing fee movement: no second ledger row.
  await m.query(
    `INSERT INTO "expense_payments"
       ("id", "tenantId", "expenseId", "amount", "paid_on", "method", "treasuryAccountId",
        "treasuryMovementId", "idempotency_key", "created_by_user_id")
     VALUES ($1,$2,$3,$4,$5::date,'gateway',$6,$7,$8,NULL)`,
    [
      newId(),
      a.tenantId,
      inserted.id,
      fromCents(feeCents),
      businessDate,
      movement.accountId,
      movement.id,
      `payout:${a.settlementId}:fee:payment`,
    ],
  );
  await syncExpenseBalance(m, a.tenantId, inserted.id);
  await recordTransition(m, a.tenantId, {
    entityType: 'expense',
    entityId: inserted.id,
    fromStatus: null,
    toStatus: 'POSTED',
    actorId: null,
    metadata: {
      event: 'created',
      source: 'SYSTEM',
      settlementId: a.settlementId,
      amount: fromCents(feeCents),
      currency: movement.currency.trim(),
    },
  });
  scheduleFinanceCacheBust(m, a.tenantId);
  return { expenseId: inserted.id, created: true, amountCents: feeCents };
}
