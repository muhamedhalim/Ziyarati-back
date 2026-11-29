import type { DataSource, EntityManager } from 'typeorm';

import {
  SubscriptionInvoiceKind,
  SubscriptionStatus,
} from '../../entities/enums';

/**
 * A HELD payment: captured and booked (the invoice is PAID), but not applied,
 * because by the time it landed the clinic's usage no longer fit the plan it
 * pays for. `subscription_invoices.held_at` marks it; applying it clears the
 * mark (`InvoiceSettlementService.applyHeldInvoice`).
 */

/** The settle outcome's `reason` for a payment that is held. */
export const PLAN_FIT_HELD_REASON = 'plan_usage_exceeded';

/**
 * Whether a payment of `kind` can still be applied to a subscription in
 * `status`. One definition for settlement and for the held-payment rules, so a
 * payment nothing can apply any more (the platform cancelled or re-assigned the
 * subscription) stops blocking the clinic. RENEWAL is never held.
 */
export function paymentApplies(
  kind: string | null | undefined,
  status: SubscriptionStatus,
): boolean {
  const lapsed =
    status === SubscriptionStatus.PAST_DUE ||
    status === SubscriptionStatus.GRACE_EXPIRED;
  switch (kind) {
    case SubscriptionInvoiceKind.INITIAL:
      return status === SubscriptionStatus.PENDING_PAYMENT;
    case SubscriptionInvoiceKind.REACTIVATION:
      return status === SubscriptionStatus.PENDING_PAYMENT || lapsed;
    case SubscriptionInvoiceKind.UPGRADE:
      return (
        status === SubscriptionStatus.TRIAL ||
        status === SubscriptionStatus.ACTIVE ||
        lapsed
      );
    default:
      return false;
  }
}

export interface HeldPayment {
  invoiceId: string;
  subscriptionId: string;
  /** The plan the money was paid for. */
  planId: string;
  paidAt: Date;
  /** The platform is giving the money back: it can no longer be applied. */
  refunding: boolean;
}

/** The clinic's held payment that can still be applied, if it has one. */
export async function findHeldPayment(
  db: DataSource | EntityManager,
  tenantId: string,
): Promise<HeldPayment | null> {
  const rows: Array<{
    invoiceId: string;
    subscriptionId: string;
    planId: string;
    paidAt: Date;
    kind: string | null;
    status: SubscriptionStatus;
    refunding: boolean;
  }> = await db.query(
    `SELECT i.id AS "invoiceId", i.subscription_id AS "subscriptionId",
            COALESCE(i.target_plan_id, s."planId") AS "planId",
            i.paid_at AS "paidAt", i.kind, s.status,
            i.refund_requested_at IS NOT NULL AS "refunding"
       FROM "subscription_invoices" i
       JOIN "subscriptions" s
         ON s.id::text = i.subscription_id AND s.deleted_at IS NULL
      WHERE i.tenant_id = $1 AND i.status = 'PAID' AND i.held_at IS NOT NULL
      ORDER BY i.held_at DESC`,
    [tenantId],
  );
  const row = rows.find((r) => paymentApplies(r.kind, r.status));
  if (!row) return null;
  return {
    invoiceId: row.invoiceId,
    subscriptionId: row.subscriptionId,
    planId: row.planId,
    paidAt: row.paidAt,
    refunding: row.refunding,
  };
}
