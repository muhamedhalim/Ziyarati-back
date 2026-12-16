import { toCents } from '../../common/utils/money.util';
import type { DataSource, EntityManager } from 'typeorm';

import type { ActivationQuote } from './trial-usage.service';

type Db = DataSource | EntityManager;

export const INVOICE_LINE_KIND = {
  PLAN: 'PLAN',
  TRIAL_OVERAGE: 'TRIAL_OVERAGE',
} as const;

export interface InvoiceLineRow {
  id: string;
  kind: 'PLAN' | 'TRIAL_OVERAGE';
  itemKey: string;
  itemKind: string | null;
  used: number;
  included: number;
  overage: number;
  units: number;
  unitSize: number;
  unitPriceMinor: number;
  amountMinor: number;
}

/**
 * Writes the itemised breakdown of an invoice. The lines MUST add up to the
 * invoice amount — checked here, before anything is written, so an invoice can
 * never be issued whose explanation disagrees with what is charged.
 */
export async function insertInvoiceLines(
  db: Db,
  invoice: { id: string; tenant_id: string; amount: string },
  quote: ActivationQuote,
): Promise<void> {
  const invoiceMinor = toCents(invoice.amount);
  if (invoiceMinor !== quote.totalMinor) {
    throw new Error(
      `invoice ${invoice.id}: lines total ${quote.totalMinor} but the invoice is ${invoiceMinor}`,
    );
  }

  await db.query(
    `INSERT INTO "subscription_invoice_lines"
       ("invoice_id","tenant_id","kind","item_key","amount_minor","unit_price_minor")
     VALUES ($1,$2,'PLAN','',$3,$3)
     ON CONFLICT DO NOTHING`,
    [invoice.id, invoice.tenant_id, quote.plan.priceMinor],
  );
  for (const l of quote.lines) {
    await db.query(
      `INSERT INTO "subscription_invoice_lines"
         ("invoice_id","tenant_id","kind","item_key","item_kind","used","included","overage","units","unit_size","unit_price_minor","amount_minor")
       VALUES ($1,$2,'TRIAL_OVERAGE',$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT DO NOTHING`,
      [
        invoice.id,
        invoice.tenant_id,
        l.itemKey,
        l.kind,
        l.used,
        l.included,
        l.overage,
        l.units,
        l.unitSize,
        l.unitPriceMinor,
        l.amountMinor,
      ],
    );
  }
}

/** The lines of the given invoices, scoped to the tenant (a foreign id simply returns nothing). */
export async function listInvoiceLines(
  db: Db,
  tenantId: string,
  invoiceIds: string[],
): Promise<Map<string, InvoiceLineRow[]>> {
  const out = new Map<string, InvoiceLineRow[]>();
  if (invoiceIds.length === 0) return out;
  const rows: Array<Record<string, string | null>> = await db.query(
    `SELECT id, invoice_id, kind, item_key, item_kind, used, included, overage, units,
            unit_size, unit_price_minor, amount_minor
       FROM "subscription_invoice_lines"
      WHERE "tenant_id" = $1 AND "invoice_id" = ANY($2::uuid[])
      ORDER BY (kind = 'PLAN') DESC, item_key ASC`,
    [tenantId, invoiceIds],
  );
  for (const r of rows) {
    const list = out.get(r.invoice_id as string) ?? [];
    list.push({
      id: r.id as string,
      kind: r.kind as InvoiceLineRow['kind'],
      itemKey: r.item_key as string,
      itemKind: r.item_kind,
      used: Number(r.used),
      included: Number(r.included),
      overage: Number(r.overage),
      units: Number(r.units),
      unitSize: Number(r.unit_size),
      unitPriceMinor: Number(r.unit_price_minor),
      amountMinor: Number(r.amount_minor),
    });
    out.set(r.invoice_id as string, list);
  }
  return out;
}
