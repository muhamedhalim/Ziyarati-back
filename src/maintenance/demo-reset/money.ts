/**
 * Real-money evidence for the demo reset.
 *
 * The owner declared the data demo, but a gateway record is only PROVEN test data when something
 * on the record says so. This module finds, per clinic, every record that references a payment
 * gateway and sorts it into one of two buckets:
 *
 *   VERIFIED_TEST   the record itself says it never moved money: a stub/noop provider, or a stored
 *                   gateway payload with `live_mode = false`.
 *   UNVERIFIED      anything else that carries a gateway reference, a paid/refunded status, a
 *                   payout, or a reconciliation exception. Status alone is never proof either way.
 *
 * A clinic with any UNVERIFIED record is HELD whole by the reset (not one of its rows is deleted)
 * until the operator releases it by id after checking the gateway dashboard. Nothing here ever
 * deletes: it only reads, and it returns ids, statuses and a masked reference, never a full one.
 */
import type { Db } from '../trial-plan-cleanup';

/** Providers/gateways whose records never moved real money. */
export const NON_MONEY_GATEWAYS = ['stub', 'noop', 'preflight'] as const;

export type EvidenceSource =
  | 'subscription_invoices'
  | 'payments'
  | 'refunds'
  | 'transactions'
  | 'settlements'
  | 'payment_reconciliation_exceptions';

export interface MoneyEvidence {
  source: EvidenceSource;
  id: string;
  tenantId: string;
  provider: string | null;
  status: string | null;
  /** Last four characters only. */
  reference: string | null;
  verifiedTest: boolean;
}

export const maskRef = (ref: string | null | undefined): string | null =>
  ref ? `…${String(ref).slice(-4)}` : null;

/**
 * One query per source. `$1` is the clinic ids as text[], `$2` the non-money gateway names.
 * `verified` is a SQL boolean: true only when the record proves it is test data.
 */
const SOURCES: ReadonlyArray<{
  source: EvidenceSource;
  sql: string;
}> = [
  {
    source: 'subscription_invoices',
    sql: `SELECT id::text AS id, tenant_id::text AS tenant_id, provider, status::text AS status,
                 coalesce(provider_reference, checkout_charge_id, refund_reference, webhook_event_id) AS ref,
                 false AS verified
            FROM subscription_invoices
           WHERE tenant_id::text = ANY($1::text[])
             AND lower(coalesce(provider, '')) <> ALL($2::text[])
             AND (status::text IN ('PAID','REFUNDED')
                  OR provider_reference IS NOT NULL OR checkout_charge_id IS NOT NULL
                  OR refund_reference IS NOT NULL OR webhook_event_id IS NOT NULL)`,
  },
  {
    source: 'payments',
    sql: `SELECT id::text AS id, "tenantId"::text AS tenant_id, gateway AS provider, status::text AS status,
                 coalesce(gateway_payment_id, provider_payout_id) AS ref,
                 coalesce(metadata ->> 'live_mode', metadata ->> 'livemode') = 'false' AS verified
            FROM payments
           WHERE "tenantId"::text = ANY($1::text[])
             AND lower(coalesce(gateway, '')) <> ALL($2::text[])
             AND (gateway_payment_id IS NOT NULL OR provider_payout_id IS NOT NULL
                  OR status::text IN ('REFUNDED','PARTIALLY_REFUNDED') OR coalesce(refunded_amount, 0) > 0)`,
  },
  {
    source: 'refunds',
    sql: `SELECT id::text AS id, "tenantId"::text AS tenant_id, NULL::text AS provider, status,
                 gateway_refund_id AS ref, false AS verified
            FROM refunds
           WHERE "tenantId"::text = ANY($1::text[]) AND gateway_refund_id IS NOT NULL
             AND $2::text[] IS NOT NULL`,
  },
  {
    source: 'transactions',
    sql: `SELECT id::text AS id, "tenantId"::text AS tenant_id, NULL::text AS provider, status,
                 gateway_transaction_id AS ref,
                 coalesce(raw_response ->> 'live_mode', raw_response ->> 'livemode') = 'false' AS verified
            FROM transactions
           WHERE "tenantId"::text = ANY($1::text[]) AND gateway_transaction_id IS NOT NULL
             AND $2::text[] IS NOT NULL`,
  },
  {
    source: 'settlements',
    sql: `SELECT id::text AS id, "tenantId"::text AS tenant_id, provider, status::text AS status,
                 coalesce(provider_payout_id, bank_reference) AS ref, false AS verified
            FROM settlements
           WHERE "tenantId"::text = ANY($1::text[])
             AND lower(coalesce(provider, '')) <> ALL($2::text[])
             AND (provider_payout_id IS NOT NULL OR bank_reference IS NOT NULL)`,
  },
  {
    source: 'payment_reconciliation_exceptions',
    sql: `SELECT id::text AS id, tenant_id::text AS tenant_id, provider, status,
                 provider_object_id AS ref, false AS verified
            FROM payment_reconciliation_exceptions
           WHERE tenant_id::text = ANY($1::text[])
             AND lower(coalesce(provider, '')) <> ALL($2::text[])`,
  },
];

export async function collectMoneyEvidence(
  db: Db,
  tenantIds: readonly string[],
): Promise<MoneyEvidence[]> {
  if (tenantIds.length === 0) return [];
  const out: MoneyEvidence[] = [];
  for (const { source, sql } of SOURCES) {
    const rows: Array<{
      id: string;
      tenant_id: string;
      provider: string | null;
      status: string | null;
      ref: string | null;
      verified: boolean | null;
    }> = await db.query(sql, [[...tenantIds], [...NON_MONEY_GATEWAYS]]);
    for (const r of rows)
      out.push({
        source,
        id: r.id,
        tenantId: r.tenant_id,
        provider: r.provider,
        status: r.status,
        reference: maskRef(r.ref),
        verifiedTest: r.verified === true,
      });
  }
  return out;
}
