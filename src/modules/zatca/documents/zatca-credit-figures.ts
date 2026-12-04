import { EntityManager, In, IsNull, Not } from 'typeorm';

import { toCents } from '../../../common/utils/money.util';
import {
  ZatcaDocument,
  type ZatcaCreditFigures,
} from '../../../entities/Zatca/ZatcaDocument';
import {
  computeCreditNoteTax,
  planCredit,
  type CreditableLine,
  type CreditRequest,
} from '../../payments/credit-allocation';
import { COUNTER_PAYMENT_GATEWAY } from '../../payments/payments.constants';

/** Printed and filed when nobody gave a reason (ZATCA requires one). */
export const DEFAULT_CREDIT_REASON = {
  REFUND: 'استرداد مبلغ | Refund',
  VOID: 'إلغاء الفاتورة | Invoice voided',
};

/** UNTDID 4461. `1` = instrument not defined: a void returns no money. */
const MEANS: Record<string, string> = {
  cash: '10',
  card: '48',
  bank_transfer: '42',
  none: '1',
};

const REASON_LIMIT = 250;

interface ItemRow {
  id: string;
  description: string;
  tax_category: 'S' | 'Z';
  tax_rate_bp: number;
  exemption_reason: string | null;
  allocated_gross_amount: string;
  net_amount: string;
  tax_amount: string;
}

/**
 * Works out, once, what a credit note takes back from each line, and keeps it on the note. The lock
 * on the invoice's document orders the notes of one invoice, so two cannot credit the same money.
 * Returns null when nothing is left to credit.
 */
export async function freezeCreditFigures(
  manager: EntityManager,
  note: ZatcaDocument,
): Promise<ZatcaCreditFigures | null> {
  const documents = manager.getRepository(ZatcaDocument);
  const { tenantId } = note;
  const originalId = note.depends_on_document_id!;
  await documents.findOneOrFail({
    where: { id: originalId, tenantId },
    select: { id: true },
    lock: { mode: 'pessimistic_write' },
  });
  const current = await documents.findOneOrFail({
    where: { id: note.id, tenantId },
    select: { id: true, credit_figures: true },
  });
  if (current.credit_figures) return current.credit_figures;

  const siblings = await documents.find({
    where: {
      tenantId,
      depends_on_document_id: originalId,
      id: Not(note.id),
      status: Not(In(['CANCELLED', 'NOT_REQUIRED'])),
      credit_figures: Not(IsNull()),
    },
    select: { id: true, credit_figures: true },
  });
  const credited = siblings.flatMap((d) => d.credit_figures!.lines);

  const items: ItemRow[] = await manager.query(
    `SELECT "id", "description", "tax_category", "tax_rate_bp", "exemption_reason",
            "allocated_gross_amount", "net_amount", "tax_amount"
       FROM "invoice_items"
      WHERE "invoiceId" = $1 AND "tenantId" = $2 AND "line_no" IS NOT NULL
      ORDER BY "line_no"`,
    [note.invoice_id, tenantId],
  );
  const lines = items.map((item): CreditableLine => {
    const earlier = credited.filter((c) => c.itemId === item.id);
    const total = (field: 'grossCents' | 'netCents' | 'taxCents') =>
      earlier.reduce((sum, c) => sum + c[field], 0);
    return {
      line: {
        key: item.id,
        category: item.tax_category,
        rateBp: Number(item.tax_rate_bp),
        exemptionReason: item.exemption_reason,
        grossCents: toCents(item.allocated_gross_amount),
        netCents: toCents(item.net_amount),
        taxCents: toCents(item.tax_amount),
      } as CreditableLine['line'],
      credited: {
        grossCents: total('grossCents'),
        netCents: total('netCents'),
        taxCents: total('taxCents'),
      },
    };
  });

  const cause = await causeOf(manager, note);
  const requests = planCredit(
    lines,
    note.source_type === 'VOID' ? null : note.gross_minor,
    cause.named,
  );
  if (requests.length === 0) return null;
  const tax = computeCreditNoteTax(lines, requests);
  const position = new Map(items.map((item, i) => [item.id, i]));
  const figures: ZatcaCreditFigures = {
    lines: [...tax.lines]
      .sort((a, b) => position.get(a.key)! - position.get(b.key)!)
      .map((line) => ({
        itemId: line.key,
        description: items[position.get(line.key)!].description,
        category: line.category as 'S' | 'Z',
        rateBp: line.rateBp,
        exemptionReason: line.exemptionReason,
        grossCents: line.grossCents,
        netCents: line.netCents,
        taxCents: line.taxCents,
      })),
    breakdown: tax.breakdown.map((c) => ({
      rateBp: c.rateBp,
      taxableCents: c.taxableCents,
      taxCents: c.taxCents,
    })),
    taxableCents: tax.taxableCents,
    taxCents: tax.taxCents,
    roundingCents: tax.payableRoundingCents,
    totalCents: tax.totalCents,
    paymentMeansCode: cause.means,
    reason: cause.reason.slice(0, REASON_LIMIT),
  };
  await documents.update({ id: note.id, tenantId }, {
    credit_figures: figures,
    taxable_minor: figures.taxableCents,
    tax_minor: figures.taxCents,
    gross_minor: figures.totalCents,
  } as never);
  return figures;
}

/** Why money went back, how, and which services the refund named. */
async function causeOf(
  manager: EntityManager,
  note: ZatcaDocument,
): Promise<{ reason: string; means: string; named: CreditRequest[] }> {
  if (note.source_type === 'VOID') {
    const [invoice]: Array<{ void_reason: string | null }> =
      await manager.query(
        `SELECT "void_reason" FROM "invoices" WHERE "id" = $1 AND "tenantId" = $2`,
        [note.invoice_id, note.tenantId],
      );
    return {
      reason: invoice?.void_reason?.trim() || DEFAULT_CREDIT_REASON.VOID,
      means: MEANS.none,
      named: [],
    };
  }
  const [refund]: Array<{
    reason: string | null;
    gateway_refund_id: string | null;
    gateway: string | null;
    payment_method: string | null;
  }> = await manager.query(
    `SELECT r."reason", r."gateway_refund_id", p."gateway", p."payment_method"
       FROM "refunds" r JOIN "payments" p ON p."id" = r."paymentId"
      WHERE r."id" = $1 AND r."tenantId" = $2`,
    [note.source_id, note.tenantId],
  );
  const named: Array<{ invoiceItemId: string; amount: string }> =
    await manager.query(
      `SELECT "invoiceItemId", "amount" FROM "refund_items"
        WHERE "refundId" = $1 AND "tenantId" = $2 ORDER BY "invoiceItemId"`,
      [note.source_id, note.tenantId],
    );
  const method =
    refund?.gateway === COUNTER_PAYMENT_GATEWAY
      ? (refund.payment_method ?? 'cash')
      : 'card';
  // A refund adopted from the provider carries our own technical note, not a reason.
  const written = refund?.gateway_refund_id?.startsWith('recon:')
    ? ''
    : refund?.reason?.trim();
  return {
    reason: written || DEFAULT_CREDIT_REASON.REFUND,
    means: MEANS[method] ?? MEANS.card,
    named: named.map((n) => ({
      key: n.invoiceItemId,
      grossCents: toCents(n.amount),
    })),
  };
}
