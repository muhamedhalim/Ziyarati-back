import { AppError, ErrorCode } from '../../common/errors';
import {
  AppointmentPaymentStatus,
  InvoicePaymentStatus,
  InvoiceSource,
  InvoiceStatus,
} from '../../entities/enums';
import type { InvoiceSnapshot } from '../../entities/Payments/Invoice';
import { fromCents, toCents } from '../../common/utils/money.util';
import {
  deriveInvoiceCollection,
  type VisitInvoiceDraft,
} from './invoice-collection';
import { CAPTURED_PAYMENT_STATUSES_SQL } from './payment-status-sql';
import { COUNTER_PAYMENT_GATEWAY } from './payments.constants';
import { cardTypeOf, type CardType } from './card-types';

/** Anything with a Postgres `query(sql, params)` — a DataSource, an EntityManager. */
interface Db {
  query(sql: string, params?: unknown[]): Promise<any>;
}

export interface InvoiceViewItem {
  serviceId: string | null;
  description: string;
  quantity: number;
  unitPrice: number;
  /** The undiscounted unit price when a promotion applied; else null. */
  originalUnitPrice: number | null;
  totalPrice: number;
}

export interface InvoiceViewPayment {
  id: string;
  amount: number;
  refundedAmount: number;
  /** `cash` / `card` / `bank_transfer` for the counter, `tap` for an online payment. */
  method: string;
  channel: 'COUNTER' | 'ONLINE';
  /** mada / gcc / visa / mastercard; null for cash and unclassified payments. */
  cardType: CardType | null;
  /** Cash handed over and returned; null when no tender was recorded. */
  amountReceived: number | null;
  changeDue: number | null;
  status: string;
  paidAt: Date | null;
  collectedBy: string | null;
  /** Shared by the payments taken together in one split; null otherwise. */
  splitGroupId: string | null;
}

/**
 * The ONE read model of a patient invoice, built from the database only. It is
 * what the checkout returns, what `GET /invoices/:id` returns and what the
 * patient page lists — the figures the user reviews are the figures stored.
 * `id` / `number` are null for a PREVIEW (a visit not yet invoiced).
 */
export interface InvoiceView {
  id: string | null;
  number: string | null;
  source: InvoiceSource;
  status: InvoiceStatus | null;
  paymentStatus: InvoicePaymentStatus;
  currency: string;
  issuedAt: Date | null;
  appointmentId: string | null;
  customerId: string | null;
  branchId: string | null;
  clinic: { name: string | null; phone: string | null };
  branch: { name: string | null; phone: string | null };
  patient: { name: string | null };
  doctor: { name: string | null };
  items: InvoiceViewItem[];
  subtotal: number;
  discount: number;
  total: number;
  paid: number;
  balanceDue: number;
  /** The visit is handled through the patient's insurance (no fee is collected). */
  insured: boolean;
  payments: InvoiceViewPayment[];
}

interface InvoiceViewRow {
  id: string;
  invoice_number: string;
  source: InvoiceSource;
  status: InvoiceStatus;
  payment_status: InvoicePaymentStatus;
  currency: string;
  total_amount: string;
  subtotal_amount: string | null;
  discount_amount: string;
  paid_amount: string;
  balance_due: string;
  issued_at: Date | null;
  appointmentId: string | null;
  customerId: string | null;
  branchId: string | null;
  snapshot: InvoiceSnapshot | null;
  appt_payment_status: AppointmentPaymentStatus | null;
}

const EMPTY_SNAPSHOT: InvoiceSnapshot = {
  clinicName: null,
  clinicPhone: null,
  branchName: null,
  branchPhone: null,
  patientName: null,
  doctorName: null,
};

/** The stored invoice with its lines and payment history (tenant-scoped; 404 otherwise). */
export async function loadInvoiceView(
  db: Db,
  tenantId: string,
  invoiceId: string,
): Promise<InvoiceView> {
  const [inv]: InvoiceViewRow[] = await db.query(
    `SELECT i."id", i."invoice_number", i."source", i."status", i."payment_status",
            i."currency", i."total_amount", i."subtotal_amount", i."discount_amount",
            i."paid_amount", i."balance_due", i."issued_at", i."appointmentId", i."customerId",
            i."branchId", i."snapshot",
            a."payment_status" AS appt_payment_status
       FROM "invoices" i
       LEFT JOIN "appointments" a ON a."id" = i."appointmentId"
      WHERE i."id" = $1 AND i."tenantId" = $2 AND i."deleted_at" IS NULL`,
    [invoiceId, tenantId],
  );
  if (!inv) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Invoice not found' });
  }

  const items: Array<{
    serviceId: string | null;
    description: string;
    quantity: number;
    unit_price: string;
    original_unit_price: string | null;
    total_price: string;
  }> = await db.query(
    `SELECT "serviceId", "description", "quantity", "unit_price",
            "original_unit_price", "total_price"
       FROM "invoice_items"
      WHERE "invoiceId" = $1 AND "tenantId" = $2
      ORDER BY "description" ASC`,
    [invoiceId, tenantId],
  );

  const payments: Array<{
    id: string;
    amount: string;
    refunded_amount: string;
    status: string;
    gateway: string | null;
    payment_method: string | null;
    card_type: string | null;
    amount_received: string | null;
    change_due: string | null;
    paid_at: Date | null;
    collected_by_name: string | null;
    split_group_id: string | null;
  }> = await db.query(
    `SELECT p."id", p."amount", p."refunded_amount", p."status", p."gateway",
            p."payment_method", p."card_type", p."amount_received", p."change_due",
            p."paid_at", p."split_group_id", u."full_name" AS collected_by_name
       FROM "payments" p
       LEFT JOIN "users" u ON u."id" = p."collected_by_user_id"
      WHERE p."invoiceId" = $1 AND p."tenantId" = $2 AND p."deleted_at" IS NULL
        AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})
      ORDER BY p."paid_at" ASC NULLS LAST, p."id" ASC`,
    [invoiceId, tenantId],
  );

  const snap = inv.snapshot ?? EMPTY_SNAPSHOT;
  const totalCents = toCents(inv.total_amount);
  const paidCents = toCents(inv.paid_amount);
  return {
    id: inv.id,
    number: inv.invoice_number,
    source: inv.source,
    status: inv.status,
    paymentStatus: inv.payment_status,
    currency: inv.currency,
    issuedAt: inv.issued_at,
    appointmentId: inv.appointmentId,
    customerId: inv.customerId,
    branchId: inv.branchId,
    clinic: { name: snap.clinicName, phone: snap.clinicPhone },
    branch: { name: snap.branchName, phone: snap.branchPhone },
    patient: { name: snap.patientName },
    doctor: { name: snap.doctorName },
    items: items.map((l) => ({
      serviceId: l.serviceId,
      description: l.description,
      quantity: Number(l.quantity),
      unitPrice: Number(l.unit_price),
      originalUnitPrice:
        l.original_unit_price === null ? null : Number(l.original_unit_price),
      totalPrice: Number(l.total_price),
    })),
    subtotal: Number(inv.subtotal_amount ?? inv.total_amount),
    discount: Number(inv.discount_amount),
    total: fromCents(totalCents),
    paid: fromCents(paidCents),
    // The one stored receivable (spec 018, R4) — never re-derived here.
    balanceDue: fromCents(toCents(inv.balance_due)),
    insured: inv.appt_payment_status === AppointmentPaymentStatus.INSURANCE,
    payments: payments.map((p) => {
      const counter = p.gateway === COUNTER_PAYMENT_GATEWAY;
      return {
        id: p.id,
        amount: Number(p.amount),
        refundedAmount: Number(p.refunded_amount),
        method: counter
          ? (p.payment_method ?? 'cash')
          : (p.gateway ?? 'online'),
        channel: counter ? ('COUNTER' as const) : ('ONLINE' as const),
        cardType: cardTypeOf(p),
        amountReceived:
          p.amount_received == null ? null : Number(p.amount_received),
        changeDue: p.change_due == null ? null : Number(p.change_due),
        status: p.status,
        paidAt: p.paid_at,
        collectedBy: p.collected_by_name,
        splitGroupId: p.split_group_id ?? null,
      };
    }),
  };
}

/**
 * The same view for a visit that has no invoice YET, from the backend-computed
 * draft (what issuing it would store). Nothing is written.
 */
export function draftInvoiceView(draft: VisitInvoiceDraft): InvoiceView {
  const {
    visit,
    itemRows,
    totalCents,
    subtotalCents,
    discountCents,
    snapshot,
  } = draft;
  const insured = visit.payment_status === AppointmentPaymentStatus.INSURANCE;
  const collection = deriveInvoiceCollection({
    totalCents,
    paidCents: 0,
    refundedCents: 0,
    returnedCents: 0,
    insured,
  });
  const paymentStatus = collection.paymentStatus;
  return {
    id: null,
    number: null,
    source: InvoiceSource.VISIT,
    status: null,
    paymentStatus,
    currency: visit.currency,
    issuedAt: null,
    appointmentId: visit.id,
    customerId: visit.customerId,
    branchId: visit.branchId,
    clinic: { name: snapshot.clinicName, phone: snapshot.clinicPhone },
    branch: { name: snapshot.branchName, phone: snapshot.branchPhone },
    patient: { name: snapshot.patientName },
    doctor: { name: snapshot.doctorName },
    items: itemRows.map((l) => ({
      serviceId: l.serviceId,
      description: l.description,
      quantity: 1,
      unitPrice: fromCents(l.unit),
      originalUnitPrice: l.original === null ? null : fromCents(l.original),
      totalPrice: fromCents(l.unit),
    })),
    subtotal: fromCents(subtotalCents),
    discount: fromCents(discountCents),
    total: fromCents(totalCents),
    paid: 0,
    balanceDue: fromCents(collection.balanceDueCents),
    insured,
    payments: [],
  };
}
