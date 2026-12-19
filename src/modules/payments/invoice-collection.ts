import { createHash } from 'node:crypto';
import {
  assertLiveBranch,
  recordCounterPaymentMovement,
  resolveChosenAccount,
} from '../treasury/treasury-hooks';
import { EntityManager } from 'typeorm';

import { AppointmentHistory } from '../../entities/Calendar&Appointments/AppointmentHistory';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import {
  AppointmentPaymentStatus,
  AppointmentStatus,
  InvoicePaymentStatus,
  InvoiceSource,
  InvoiceStatus,
  PaymentStatus,
} from '../../entities/enums';
import type { InvoiceSnapshot } from '../../entities/Payments/Invoice';
import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import { applyInvoiceTax } from './apply-invoice-tax';
import { recordInvoiceObligation } from '../zatca/documents/zatca-document.hooks';
import {
  CAPTURED_PAYMENT_STATUSES,
  CAPTURED_PAYMENT_STATUSES_SQL,
  COLLECTED_PAYMENT_STATUSES_SQL,
  NET_COLLECTED_SQL,
} from './payment-status-sql';
import type { CardType } from './card-types';
import {
  COUNTER_PAYMENT_GATEWAY,
  CounterPaymentMethod,
  PAYMENT_PURPOSE,
  SETTLEMENT_MODE,
  TRANSACTION_TYPE,
} from './payments.constants';
import { platformToday } from '../scheduling/timezone.util';

/**
 * The ONE implementation of "issue a patient invoice for a visit" and "record
 * money against an invoice" — shared by the visit checkout (queue + appointment
 * page), the `mark-paid` route, the further-payment route and the Tap capture
 * consumer. Plain functions over an `EntityManager` (like
 * `recordSaleForCompletedVisit`) so the caller owns the transaction and no
 * Nest module needs to depend on another.
 *
 * Money rules:
 *  - the invoice TOTAL is the appointment's server-side price snapshot
 *    (`appointments.total_amount`); nothing a client sends can change it;
 *  - all arithmetic is in integer cents;
 *  - `invoices.paid_amount / payment_status / status / paid_at` are written by
 *    `syncInvoiceBalance` and nowhere else, always RECOMPUTED from the
 *    invoice's `payments` rows under the invoice row lock;
 *  - an invoice is never overpaid and money is never counted twice.
 */

/** Machine-readable half of a refusal (`publicContext.reason`). */
export const INVOICE_REFUSAL = {
  NOT_COMPLETED: 'VISIT_NOT_COMPLETED',
  INSURANCE: 'VISIT_COVERED_BY_INSURANCE',
  REFUNDED: 'VISIT_ALREADY_REFUNDED',
  NO_FEE: 'VISIT_HAS_NO_FEE',
  ALREADY_PAID: 'INVOICE_ALREADY_PAID',
  VOID: 'INVOICE_VOID',
  AMOUNT_EXCEEDS_BALANCE: 'AMOUNT_EXCEEDS_BALANCE',
  KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  INVALID_AMOUNT: 'INVALID_PAYMENT_AMOUNT',
  /** Cash handed over does not cover the outstanding balance. */
  CASH_BELOW_BALANCE: 'CASH_RECEIVED_BELOW_BALANCE',
  /** The balance moved since the cashier saw it. */
  BALANCE_CHANGED: 'BALANCE_CHANGED',
  /** A card type on a non-card payment, or cash tender on a non-cash one. */
  INVALID_TENDER: 'INVALID_TENDER',
  /** A split's lines do not add up to the outstanding balance. */
  SPLIT_TOTAL_MISMATCH: 'SPLIT_TOTAL_MISMATCH',
  /** The same method (and card type) twice in one split. */
  SPLIT_DUPLICATE_METHOD: 'SPLIT_DUPLICATE_METHOD',
  /** Fewer than two or too many lines, or a line that is incomplete. */
  SPLIT_INVALID_LINES: 'SPLIT_INVALID_LINES',
} as const;

export interface InvoiceBalance {
  invoiceId: string;
  totalAmount: number;
  paidAmount: number;
  balanceDue: number;
  paymentStatus: InvoicePaymentStatus;
  status: InvoiceStatus;
  currency: string;
}

/**
 * The ONE collection-state rule (spec 018, R4 / Q2 / OD-2, task T038).
 *
 * All figures are integer cents:
 *  - `paid`     Σ captured payments, gross;
 *  - `refunded` Σ successful refunds (the payments' `refunded_amount` mirror);
 *  - `returned` the part of `refunded` classified RETURN when it completed
 *                (the invoice was NOT fully paid: money went back, it is still
 *                owed — a collection reversal). The rest is a CREDIT (the invoice
 *                was fully paid: a sale was given back, nothing new is owed);
 *                legacy refunds without a classification count as credits.
 *
 *   held       = paid − refunded                       (money still held)
 *   balanceDue = max(total − credited − (paid − returned), 0)
 *
 * Statuses: PAID (nothing owed, nothing credited back), PARTIALLY_PAID (owes and
 * holds some), UNPAID (owes and holds nothing — never paid, or everything went
 * back as a RETURN), PARTIALLY_REFUNDED / REFUNDED (credited back, nothing owed),
 * INSURANCE (insured and untouched).
 */
export interface InvoiceCollectionInput {
  totalCents: number;
  paidCents: number;
  refundedCents: number;
  returnedCents: number;
  insured: boolean;
  /** VOID and DRAFT invoices are not receivables. */
  excludedFromReceivables?: boolean;
}

export interface InvoiceCollection {
  paymentStatus: InvoicePaymentStatus;
  /** Money still held for the invoice (what `invoices.paid_amount` stores). */
  heldCents: number;
  /** What the patient still owes (what `invoices.balance_due` stores). */
  balanceDueCents: number;
}

export function deriveInvoiceCollection(
  input: InvoiceCollectionInput,
): InvoiceCollection {
  const totalCents = Math.max(input.totalCents, 0);
  const paidCents = Math.max(input.paidCents, 0);
  const refundedCents = Math.min(Math.max(input.refundedCents, 0), paidCents);
  const returnedCents = Math.min(
    Math.max(input.returnedCents, 0),
    refundedCents,
  );
  const creditedCents = refundedCents - returnedCents;
  const heldCents = paidCents - refundedCents;

  const dueCents = Math.max(
    totalCents - creditedCents - (paidCents - returnedCents),
    0,
  );

  let paymentStatus: InvoicePaymentStatus;
  if (input.insured && heldCents === 0 && refundedCents === 0) {
    paymentStatus = InvoicePaymentStatus.INSURANCE;
  } else if (dueCents > 0) {
    paymentStatus =
      heldCents > 0
        ? InvoicePaymentStatus.PARTIALLY_PAID
        : InvoicePaymentStatus.UNPAID;
  } else if (creditedCents === 0) {
    paymentStatus = InvoicePaymentStatus.PAID;
  } else {
    paymentStatus =
      heldCents > 0
        ? InvoicePaymentStatus.PARTIALLY_REFUNDED
        : InvoicePaymentStatus.REFUNDED;
  }

  const owes =
    paymentStatus !== InvoicePaymentStatus.INSURANCE &&
    !input.excludedFromReceivables;
  return {
    paymentStatus,
    heldCents,
    balanceDueCents: owes ? dueCents : 0,
  };
}

/**
 * What a refund did to its invoice (spec 018, OD-2 / OD-12, `refunds.invoice_effect`):
 *
 *  - `CREDIT` — the invoice owed nothing when the refund completed, so the refund
 *    gives a sale back (a *sales refund*; nothing is owed afterwards);
 *  - `RETURN` — the invoice was not fully paid, so the refund only returns money
 *    already collected and the amount stays owed (a *collection reversal*).
 *
 * Pure rule over integer cents, shared with the receivable (balance-due) rule:
 * `balanceDue = max(total − credits − (paid − returned), 0)`, where `credits`
 * are the earlier refunds that were credits (legacy NULL counts as a credit) and
 * `returned` the earlier ones that were returns.
 */
export function balanceDueBeforeRefundCents(input: {
  totalCents: number;
  paidCents: number;
  creditedCents: number;
  returnedCents: number;
}): number {
  const { totalCents, paidCents, creditedCents, returnedCents } = input;
  return Math.max(totalCents - creditedCents - (paidCents - returnedCents), 0);
}

/**
 * Classifies a refund that is completing NOW against its invoice. Locks the
 * invoice row (the same lock order `syncInvoiceBalance` takes right after, under
 * the caller's payment lock), reads the dated facts in ONE statement and applies
 * {@link balanceDueBeforeRefundCents}. `excludeRefundId` is the completing
 * refund itself.
 */
export async function refundInvoiceEffect(
  manager: EntityManager,
  tenantId: string,
  invoiceId: string,
  excludeRefundId: string,
): Promise<'CREDIT' | 'RETURN' | null> {
  const [row]: Array<{
    total: string;
    paid: string;
    credited: string;
    returned: string;
  }> = await manager.query(
    `SELECT i."total_amount" AS total,
            COALESCE((SELECT SUM(p."amount") FROM "payments" p
                       WHERE p."tenantId" = $2 AND p."invoiceId" = i."id"
                         AND p."deleted_at" IS NULL
                         AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})), 0) AS paid,
            COALESCE((SELECT SUM(r."amount") FROM "refunds" r
                        JOIN "payments" p ON p."id" = r."paymentId"
                       WHERE r."tenantId" = $2 AND p."invoiceId" = i."id"
                         AND r."status" = 'SUCCEEDED' AND r."id" <> $3
                         AND (r."invoice_effect" IS NULL OR r."invoice_effect" = 'CREDIT')), 0) AS credited,
            COALESCE((SELECT SUM(r."amount") FROM "refunds" r
                        JOIN "payments" p ON p."id" = r."paymentId"
                       WHERE r."tenantId" = $2 AND p."invoiceId" = i."id"
                         AND r."status" = 'SUCCEEDED' AND r."id" <> $3
                         AND r."invoice_effect" = 'RETURN'), 0) AS returned
       FROM "invoices" i
      WHERE i."id" = $1 AND i."tenantId" = $2
        FOR UPDATE OF i`,
    [invoiceId, tenantId, excludeRefundId],
  );
  if (!row) return null;
  const due = balanceDueBeforeRefundCents({
    totalCents: toCents(row.total),
    paidCents: toCents(row.paid),
    creditedCents: toCents(row.credited),
    returnedCents: toCents(row.returned),
  });
  return due === 0 ? 'CREDIT' : 'RETURN';
}

/**
 * Tenant-scoped sequential number, e.g. `INV-2026-000001`. A monotonic
 * per-tenant counter incremented atomically (`INSERT … ON CONFLICT DO UPDATE`),
 * so two concurrent issues can never compute the same number.
 */
export async function nextInvoiceNumber(
  manager: EntityManager,
  tenantId: string,
): Promise<string> {
  const rows: Array<{ seq: string }> = await manager.query(
    `INSERT INTO tenant_counters (tenant_id, name, seq)
     VALUES ($1, 'invoice', 1)
     ON CONFLICT (tenant_id, name)
     DO UPDATE SET seq = tenant_counters.seq + 1
     RETURNING seq`,
    [tenantId],
  );
  const seq = Number(rows[0]?.seq ?? 1);
  const year = platformToday().slice(0, 4);
  return `INV-${year}-${String(seq).padStart(6, '0')}`;
}

interface InvoiceRow {
  id: string;
  total_amount: string;
  status: InvoiceStatus;
  payment_status: InvoicePaymentStatus;
  paid_at: Date | null;
  currency: string;
  appointmentId: string | null;
  branchId: string | null;
  customerId: string | null;
  appt_payment_status: AppointmentPaymentStatus | null;
  appt_status: AppointmentStatus | null;
}

async function lockInvoice(
  manager: EntityManager,
  tenantId: string,
  invoiceId: string,
): Promise<InvoiceRow> {
  const rows: InvoiceRow[] = await manager.query(
    `SELECT i."id", i."total_amount", i."status", i."payment_status", i."paid_at",
            i."currency", i."appointmentId", i."branchId", i."customerId",
            a."payment_status" AS appt_payment_status, a."status" AS appt_status
       FROM "invoices" i
       LEFT JOIN "appointments" a ON a."id" = i."appointmentId"
      WHERE i."id" = $1 AND i."tenantId" = $2 AND i."deleted_at" IS NULL
        FOR UPDATE OF i`,
    [invoiceId, tenantId],
  );
  if (!rows[0]) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Invoice not found' });
  }
  return rows[0];
}

/**
 * Recomputes an invoice's collection state from its payments and stores it.
 * The ONLY writer of `paid_amount`, `payment_status`, `status` and `paid_at`.
 *
 * It also ADOPTS captured booking payments of the same visit that are not yet
 * linked to an invoice (an online payment that landed first, or a legacy
 * counter payment), so the balance can never ignore money already collected.
 */
export async function syncInvoiceBalance(
  manager: EntityManager,
  tenantId: string,
  invoiceId: string,
): Promise<InvoiceBalance> {
  const inv = await lockInvoice(manager, tenantId, invoiceId);

  if (inv.appointmentId) {
    await manager.query(
      `UPDATE "payments" SET "invoiceId" = $1
        WHERE "tenantId" = $2 AND "appointmentId" = $3 AND "invoiceId" IS NULL
          AND "deleted_at" IS NULL AND "purpose" = '${PAYMENT_PURPOSE.BOOKING}'
          AND "status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})`,
      [invoiceId, tenantId, inv.appointmentId],
    );
  }

  const [agg]: Array<{
    net: string;
    paid: string;
    refunded: string;
    returned: string;
  }> = await manager.query(
    `SELECT COALESCE(SUM(CASE WHEN p."status" IN (${COLLECTED_PAYMENT_STATUSES_SQL})
                              THEN ${NET_COLLECTED_SQL} ELSE 0 END), 0) AS net,
            COALESCE(SUM(p."amount"), 0) AS paid,
            COALESCE(SUM(p."refunded_amount"), 0) AS refunded,
            COALESCE((SELECT SUM(r."amount") FROM "refunds" r
                        JOIN "payments" rp ON rp."id" = r."paymentId"
                       WHERE r."tenantId" = $1 AND rp."invoiceId" = $2
                         AND rp."deleted_at" IS NULL
                         AND r."status" = 'SUCCEEDED'
                         AND r."invoice_effect" = 'RETURN'), 0) AS returned
       FROM "payments" p
      WHERE p."tenantId" = $1 AND p."invoiceId" = $2 AND p."deleted_at" IS NULL
        AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})`,
    [tenantId, invoiceId],
  );

  const totalCents = toCents(inv.total_amount);
  const excluded =
    inv.status === InvoiceStatus.VOID || inv.status === InvoiceStatus.DRAFT;
  const collection = deriveInvoiceCollection({
    totalCents,
    paidCents: toCents(agg.paid),
    refundedCents: toCents(agg.refunded),
    returnedCents: toCents(agg.returned),
    insured: inv.appt_payment_status === AppointmentPaymentStatus.INSURANCE,
    excludedFromReceivables: excluded,
  });
  const { paymentStatus } = collection;
  // `paid_amount` keeps its meaning: the money still held for the invoice.
  const netCents = toCents(agg.net);

  // `status` keeps its existing enum: PAID / REFUNDED mirror the collection
  // state, VOID is never touched, a DRAFT hand-made invoice stays DRAFT.
  let status = inv.status;
  if (status !== InvoiceStatus.VOID && status !== InvoiceStatus.DRAFT) {
    status =
      paymentStatus === InvoicePaymentStatus.PAID
        ? InvoiceStatus.PAID
        : paymentStatus === InvoicePaymentStatus.REFUNDED
          ? InvoiceStatus.REFUNDED
          : InvoiceStatus.OPEN;
  }

  await manager.query(
    `UPDATE "invoices"
        SET "paid_amount" = $3, "payment_status" = $4::text, "status" = $5,
            "balance_due" = $6,
            "paid_at" = CASE WHEN $4::text = 'PAID' THEN COALESCE("paid_at", now()) ELSE NULL END
      WHERE "id" = $1 AND "tenantId" = $2`,
    [
      invoiceId,
      tenantId,
      fromCents(netCents),
      paymentStatus,
      status,
      fromCents(collection.balanceDueCents),
    ],
  );

  // The booking's own payment axis follows only the fully-paid transition; a
  // partly paid visit stays UNPAID there (the invoice carries the detail).
  if (
    inv.appointmentId &&
    paymentStatus === InvoicePaymentStatus.PAID &&
    totalCents > 0
  ) {
    await manager.query(
      `UPDATE "appointments" SET "payment_status" = '${AppointmentPaymentStatus.PAID}'
        WHERE "id" = $1 AND "tenantId" = $2
          AND "payment_status" IN ('${AppointmentPaymentStatus.UNPAID}', '${AppointmentPaymentStatus.DEPOSIT_PAID}')`,
      [inv.appointmentId, tenantId],
    );
  }

  return {
    invoiceId,
    totalAmount: fromCents(totalCents),
    paidAmount: fromCents(netCents),
    balanceDue: fromCents(collection.balanceDueCents),
    paymentStatus,
    status,
    currency: inv.currency,
  };
}

// ─────────────────────────────── ISSUE ─────────────────────────────────── //

export interface VisitForInvoice {
  id: string;
  status: AppointmentStatus;
  payment_status: AppointmentPaymentStatus;
  total_amount: string | null;
  currency: string;
  branchId: string | null;
  customerId: string | null;
  staffId: string | null;
  clinic_name: string | null;
  clinic_phone: string | null;
  branch_name: string | null;
  branch_phone: string | null;
  patient_name: string | null;
  doctor_name: string | null;
}

interface VisitLine {
  serviceId: string | null;
  name: string | null;
  price: string;
  original_price: string | null;
}

/** One line of a visit invoice, in cents. */
export interface DraftLine {
  serviceId: string | null;
  description: string;
  unit: number;
  original: number | null;
}

export interface VisitInvoiceDraft {
  visit: VisitForInvoice;
  itemRows: DraftLine[];
  totalCents: number;
  subtotalCents: number;
  discountCents: number;
  snapshot: InvoiceSnapshot;
}

/**
 * What a visit's invoice WILL say, computed from backend data only — the one
 * calculation shared by issuing the invoice and by the checkout preview, so the
 * reviewed figures and the issued figures can never disagree.
 */
export async function buildVisitInvoiceDraft(
  manager: EntityManager,
  tenantId: string,
  appointmentId: string,
): Promise<VisitInvoiceDraft> {
  const [visit]: VisitForInvoice[] = await manager.query(
    `SELECT a."id", a."status", a."payment_status", a."total_amount", a."currency",
            a."branchId", a."customerId", a."staffId",
            t."name" AS clinic_name, t."contact_phone" AS clinic_phone,
            b."name" AS branch_name, b."phone" AS branch_phone,
            c."full_name" AS patient_name, u."full_name" AS doctor_name
       FROM "appointments" a
       JOIN "tenants" t ON t."id" = a."tenantId"
       LEFT JOIN "branches" b ON b."id" = a."branchId"
       LEFT JOIN "customers" c ON c."id" = a."customerId"
       LEFT JOIN "staff_profiles" sp ON sp."id" = a."staffId"
       LEFT JOIN "users" u ON u."id" = sp."user_id"
      WHERE a."id" = $1 AND a."tenantId" = $2`,
    [appointmentId, tenantId],
  );
  if (!visit) {
    throw new AppError(ErrorCode.NOT_FOUND, {
      message: 'Appointment not found',
    });
  }

  const lines: VisitLine[] = await manager.query(
    `SELECT aps."serviceId", s."name", aps."price", aps."original_price"
       FROM "appointment_services" aps
       LEFT JOIN "services" s ON s."id" = aps."serviceId"
      WHERE aps."appointmentId" = $1
      ORDER BY aps."created_at" ASC, aps."id" ASC`,
    [appointmentId],
  );

  // The authoritative total is the booking's price snapshot, never a re-sum.
  const totalCents = toCents(visit.total_amount ?? 0);
  const lineCents = lines.map((l) => ({
    ...l,
    priceCents: toCents(l.price),
    originalCents: toCents(l.original_price ?? l.price),
  }));
  const linesSubtotal = lineCents.reduce((s, l) => s + l.originalCents, 0);
  // A snapshot that exceeds its lines (or has none) is shown as it was booked,
  // with no discount: the invoice never invents a discount.
  const subtotalCents = Math.max(linesSubtotal, totalCents);
  const discountCents = subtotalCents - totalCents;

  const snapshot: InvoiceSnapshot = {
    clinicName: visit.clinic_name,
    clinicPhone: visit.clinic_phone,
    branchName: visit.branch_name,
    branchPhone: visit.branch_phone,
    patientName: visit.patient_name,
    doctorName: visit.doctor_name,
  };

  const itemRows =
    lineCents.length > 0
      ? lineCents.map((l) => ({
          serviceId: l.serviceId,
          description: l.name ?? 'Service',
          unit: l.priceCents,
          original: l.originalCents !== l.priceCents ? l.originalCents : null,
        }))
      : totalCents > 0
        ? [
            {
              serviceId: null,
              description: 'Consultation',
              unit: totalCents,
              original: null,
            },
          ]
        : [];
  return {
    visit,
    itemRows,
    totalCents,
    subtotalCents,
    discountCents,
    snapshot,
  };
}

export interface IssuedInvoice {
  invoiceId: string;
  /** `true` when THIS call created it; `false` when the visit already had one. */
  created: boolean;
}

/**
 * Issues (or returns) the live invoice of a visit. The caller must already hold
 * the appointment row lock. Idempotent: the partial unique index
 * `UQ_invoices_appointment_live` is the database backstop behind the lookup.
 */
export async function issueInvoiceForAppointment(
  manager: EntityManager,
  args: {
    tenantId: string;
    appointmentId: string;
    source: InvoiceSource.VISIT | InvoiceSource.ONLINE_PAYMENT;
    actorUserId: string | null;
  },
): Promise<IssuedInvoice> {
  const { tenantId, appointmentId, source, actorUserId } = args;

  const existing = await findLiveInvoiceId(manager, tenantId, appointmentId);
  if (existing) return { invoiceId: existing, created: false };

  const {
    visit,
    itemRows,
    totalCents,
    subtotalCents,
    discountCents,
    snapshot,
  } = await buildVisitInvoiceDraft(manager, tenantId, appointmentId);

  const number = await nextInvoiceNumber(manager, tenantId);
  const inserted: Array<{ id: string }> = await manager.query(
    `INSERT INTO "invoices"
       ("tenantId", "appointmentId", "customerId", "branchId", "staffId",
        "invoice_number", "currency", "total_amount", "subtotal_amount",
        "discount_amount", "status", "source", "payment_status",
        "issued_at", "issued_by_user_id", "snapshot")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '${InvoiceStatus.OPEN}', $11,
             '${InvoicePaymentStatus.UNPAID}', now(), $12, $13::jsonb)
     ON CONFLICT DO NOTHING
     RETURNING "id"`,
    [
      tenantId,
      appointmentId,
      visit.customerId,
      visit.branchId,
      visit.staffId,
      number,
      visit.currency,
      fromCents(totalCents),
      fromCents(subtotalCents),
      fromCents(discountCents),
      source,
      isUuid(actorUserId) ? actorUserId : null,
      JSON.stringify(snapshot),
    ],
  );
  if (inserted.length === 0) {
    // The unique index turned us away: another request issued it first.
    const winner = await findLiveInvoiceId(manager, tenantId, appointmentId);
    if (winner) return { invoiceId: winner, created: false };
    throw new AppError(ErrorCode.CONFLICT, {
      message: 'An invoice for this visit could not be issued',
    });
  }
  const invoiceId = inserted[0].id;

  for (const item of itemRows) {
    await manager.query(
      `INSERT INTO "invoice_items"
         ("invoiceId", "tenantId", "serviceId", "description", "quantity",
          "unit_price", "total_price", "original_unit_price")
       VALUES ($1, $2, $3, $4, 1, $5, $5, $6)`,
      [
        invoiceId,
        tenantId,
        item.serviceId,
        item.description,
        fromCents(item.unit),
        item.original === null ? null : fromCents(item.original),
      ],
    );
  }

  await applyInvoiceTax(manager, tenantId, invoiceId);
  // Sets the real payment_status (insured / zero-fee / money already taken).
  await syncInvoiceBalance(manager, tenantId, invoiceId);
  await recordInvoiceObligation(manager, tenantId, invoiceId);
  return { invoiceId, created: true };
}

async function findLiveInvoiceId(
  manager: EntityManager,
  tenantId: string,
  appointmentId: string,
): Promise<string | null> {
  const rows: Array<{ id: string }> = await manager.query(
    `SELECT "id" FROM "invoices"
      WHERE "tenantId" = $1 AND "appointmentId" = $2
        AND "source" <> '${InvoiceSource.MANUAL}' AND "status" <> '${InvoiceStatus.VOID}'
        AND "deleted_at" IS NULL
      LIMIT 1`,
    [tenantId, appointmentId],
  );
  return rows[0]?.id ?? null;
}

// ─────────────────────────────── COLLECT ───────────────────────────────── //

export interface CounterPaymentResult {
  paymentId: string;
  amount: number;
  method: CounterPaymentMethod;
  paidAt: Date | null;
  cardType: CardType | null;
  /** Cash handed over and returned; both null when no tender was recorded. */
  amountReceived: number | null;
  changeDue: number | null;
  /** `true` when this idempotency key had already recorded this payment. */
  replay: boolean;
  balance: InvoiceBalance;
}

interface ExistingPayment {
  id: string;
  invoiceId: string | null;
  amount: string;
  payment_method: string | null;
  paid_at: Date | null;
  card_type: string | null;
  amount_received: string | null;
  split_group_id: string | null;
}

/**
 * Refuses an invoice that can take no further money, on its freshly recomputed
 * state: void, insured, refunded or already fully paid.
 */
function assertCollectable(
  storedStatus: InvoiceStatus,
  state: InvoiceBalance,
): void {
  if (storedStatus === InvoiceStatus.VOID) {
    throw new AppError(ErrorCode.CONFLICT, {
      message: 'This invoice is void',
      publicContext: { reason: INVOICE_REFUSAL.VOID },
    });
  }
  if (state.paymentStatus === InvoicePaymentStatus.INSURANCE) {
    throw new AppError(ErrorCode.CONFLICT, {
      message:
        'This visit is handled through the patient’s insurance, so no fee is collected here',
      publicContext: { reason: INVOICE_REFUSAL.INSURANCE },
    });
  }
  if (
    state.paymentStatus === InvoicePaymentStatus.REFUNDED ||
    state.paymentStatus === InvoicePaymentStatus.PARTIALLY_REFUNDED
  ) {
    throw new AppError(ErrorCode.CONFLICT, {
      message:
        'This invoice’s payment was refunded and cannot be re-collected here',
      publicContext: { reason: INVOICE_REFUSAL.REFUNDED },
    });
  }
  if (state.paymentStatus === InvoicePaymentStatus.PAID) {
    throw new AppError(ErrorCode.CONFLICT, {
      message: 'This invoice is already fully paid',
      publicContext: { reason: INVOICE_REFUSAL.ALREADY_PAID },
    });
  }
}

const keyReused = (message: string): AppError =>
  new AppError(ErrorCode.CONFLICT, {
    message,
    publicContext: { reason: INVOICE_REFUSAL.KEY_REUSED },
  });

/** `payments.idempotency_key` of a counter payment. */
const counterKey = (tenantId: string, idempotencyKey: string): string =>
  `${COUNTER_PAYMENT_GATEWAY}:${tenantId}:${idempotencyKey}`;

/**
 * Records ONE counter payment (cash / in-clinic card) against an invoice.
 * Under the invoice row lock, so concurrent instalments serialise and the
 * balance check below always sees the previous one.
 *
 *  - the same `idempotencyKey` replays the original payment; reusing it for a
 *    different amount / method / invoice is a 409;
 *  - an insured, void, fully paid or refunded invoice is refused;
 *  - an amount ≤ 0 or above the outstanding balance is refused (no overpayment
 *    concept exists in this architecture);
 *  - when the cash handed over is given (`amountReceived`), it must cover the
 *    whole outstanding balance and the payment must settle exactly that balance;
 *    the change is computed here and the surplus is never counted as money;
 *  - `cardType` only describes a card payment — it confirms nothing.
 */
export async function recordCounterPayment(
  manager: EntityManager,
  args: {
    tenantId: string;
    invoiceId: string;
    method: CounterPaymentMethod;
    amount: number;
    idempotencyKey: string;
    actorUserId: string | null;
    note?: string;
    /** Card payments only: the scheme the cashier selected. */
    cardType?: CardType;
    /** Cash payments only: what the customer handed over. */
    amountReceived?: number;
    /** Treasury (spec 018, T060): where a CARD payment lands (default: the clinic's default bank). */
    treasuryAccountId?: string;
    /**
     * The branch taking this payment for an invoice with no branch (its cash box takes
     * the cash). Stored on the payment, whatever the method, so the branch's daily close
     * and shift count it.
     */
    branchId?: string;
    /** Set by `recordSplitPayment` only: the split this line belongs to. */
    splitGroupId?: string;
    /** Branch / ownership check, run on the locked invoice before anything is written. */
    assertAccess?: (inv: { branchId: string | null }) => void | Promise<void>;
  },
): Promise<CounterPaymentResult> {
  const { tenantId, invoiceId, method, idempotencyKey, actorUserId } = args;
  const amountCents = toCents(args.amount);
  const key = counterKey(tenantId, idempotencyKey);
  const splitGroupId = args.splitGroupId ?? null;
  const cardType = args.cardType ?? null;
  const receivedCents =
    args.amountReceived === undefined ? null : toCents(args.amountReceived);
  if (
    (cardType !== null && method !== 'card') ||
    (receivedCents !== null && method !== 'cash')
  ) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message:
        'A card type applies only to card payments, and cash received only to cash payments',
      publicContext: { reason: INVOICE_REFUSAL.INVALID_TENDER },
    });
  }
  const tender = {
    cardType,
    amountReceived: receivedCents === null ? null : fromCents(receivedCents),
    changeDue:
      receivedCents === null ? null : fromCents(receivedCents - amountCents),
  };
  /** A stored payment is the same submission only if every submitted figure matches. */
  const sameSubmission = (p: ExistingPayment): boolean =>
    p.invoiceId === invoiceId &&
    toCents(p.amount) === amountCents &&
    p.payment_method === method &&
    (p.card_type ?? null) === cardType &&
    (p.amount_received == null ? null : toCents(p.amount_received)) ===
      receivedCents &&
    (p.split_group_id ?? null) === splitGroupId;

  const inv = await lockInvoice(manager, tenantId, invoiceId);
  if (args.assertAccess) await args.assertAccess({ branchId: inv.branchId });

  // 1. Replay of a payment this key already recorded.
  const replay = await findPaymentByKey(manager, tenantId, key);
  if (replay) {
    if (!sameSubmission(replay)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'This Idempotency-Key was already used for a different payment',
        publicContext: { reason: INVOICE_REFUSAL.KEY_REUSED },
      });
    }
    return {
      paymentId: replay.id,
      amount: fromCents(amountCents),
      method,
      paidAt: replay.paid_at,
      ...tender,
      replay: true,
      balance: await syncInvoiceBalance(manager, tenantId, invoiceId),
    };
  }

  // 2. Eligibility — on the freshly recomputed state (adopts online money).
  const state = await syncInvoiceBalance(manager, tenantId, invoiceId);
  assertCollectable(inv.status, state);
  if (!(amountCents > 0)) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: 'The payment amount must be greater than zero',
      publicContext: { reason: INVOICE_REFUSAL.INVALID_AMOUNT },
    });
  }
  const balanceCents = toCents(state.balanceDue);
  if (receivedCents !== null) {
    if (receivedCents < balanceCents) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'The cash received does not cover the outstanding balance',
        publicContext: {
          reason: INVOICE_REFUSAL.CASH_BELOW_BALANCE,
          balanceDue: state.balanceDue,
          remaining: fromCents(balanceCents - receivedCents),
        },
      });
    }
    if (amountCents !== balanceCents) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'The outstanding balance is not the amount being paid',
        publicContext: {
          reason: INVOICE_REFUSAL.BALANCE_CHANGED,
          balanceDue: state.balanceDue,
        },
      });
    }
  }
  if (amountCents > balanceCents) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: 'The payment is more than the outstanding balance',
      publicContext: {
        reason: INVOICE_REFUSAL.AMOUNT_EXCEEDS_BALANCE,
        balanceDue: state.balanceDue,
      },
    });
  }

  // The invoice's branch always wins; only a branchless invoice takes the caller's.
  const branchId = inv.branchId ?? args.branchId ?? null;
  if (!inv.branchId && branchId) {
    await assertLiveBranch(manager, tenantId, branchId);
  }

  // 3. A still-open ONLINE attempt for this visit must not stay payable after
  //    the clinic took money for it.
  if (inv.appointmentId) {
    await manager.query(
      `UPDATE "payments"
          SET status = 'FAILED', failure_reason = 'Paid at the clinic counter'
        WHERE "tenantId" = $1 AND "appointmentId" = $2 AND status = 'PENDING'`,
      [tenantId, inv.appointmentId],
    );
  }

  // 4. The payment. Everything but amount/method comes from the DB row above.
  const amount = fromCents(amountCents);
  const inserted: Array<{ id: string; paid_at: Date }> = await manager.query(
    `INSERT INTO "payments"
       ("tenantId", "branchId", "appointmentId", "customerId", "invoiceId",
        "amount", "currency", "status", "gateway", "idempotency_key",
        "gateway_fee", "platform_fee", "net_amount", "payment_method",
        "purpose", "settlement_mode", "fees_reconciled_at", "metadata",
        "paid_at", "collected_by_user_id", "card_type", "amount_received",
        "change_due", "split_group_id")
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'PAID', $8, $9,
             0, 0, $6, $10, $11, $12, now(), $13::jsonb, now(), $14, $15, $16, $17, $18)
     ON CONFLICT DO NOTHING
     RETURNING "id", "paid_at"`,
    [
      tenantId,
      branchId,
      inv.appointmentId,
      inv.customerId,
      invoiceId,
      amount,
      inv.currency,
      COUNTER_PAYMENT_GATEWAY,
      key,
      method,
      PAYMENT_PURPOSE.BOOKING,
      SETTLEMENT_MODE.NONE,
      JSON.stringify({
        collectedByUserId: actorUserId,
        source: 'counter',
        ...(args.note ? { note: args.note } : {}),
      }),
      isUuid(actorUserId) ? actorUserId : null,
      tender.cardType,
      tender.amountReceived,
      tender.changeDue,
      splitGroupId,
    ],
  );
  if (inserted.length === 0) {
    // The unique key turned us away (a concurrent identical request won).
    const winner = await findPaymentByKey(manager, tenantId, key);
    if (winner && sameSubmission(winner)) {
      return {
        paymentId: winner.id,
        amount,
        method,
        paidAt: winner.paid_at,
        ...tender,
        replay: true,
        balance: await syncInvoiceBalance(manager, tenantId, invoiceId),
      };
    }
    throw new AppError(ErrorCode.CONFLICT, {
      message: 'A different payment already uses this Idempotency-Key',
      publicContext: { reason: INVOICE_REFUSAL.KEY_REUSED },
    });
  }
  const paymentId = inserted[0].id;

  // 5. Ledger row, same shape the online flow writes for a capture.
  await manager.query(
    `INSERT INTO "transactions"
       ("tenantId", "paymentId", "type", "amount", "status", "raw_response")
     VALUES ($1, $2, $3, $4, 'paid', $5::jsonb)`,
    [
      tenantId,
      paymentId,
      TRANSACTION_TYPE.CHARGE,
      amount,
      JSON.stringify({
        source: 'counter',
        method,
        collectedByUserId: actorUserId,
        ...(splitGroupId ? { splitGroupId } : {}),
        ...(tender.cardType ? { cardType: tender.cardType } : {}),
        ...(tender.amountReceived !== null
          ? {
              amountReceived: tender.amountReceived,
              changeDue: tender.changeDue,
            }
          : {}),
      }),
    ],
  );

  // 5b. The treasury movement, in this same transaction (spec 018, T060): a counter
  //     payment is never recorded without its cash-box / bank inflow (once tracking has started).
  await recordCounterPaymentMovement(manager, {
    tenantId,
    paymentId,
    method,
    amountCents,
    currency: inv.currency,
    invoiceBranchId: inv.branchId,
    requestedBranchId: args.branchId ?? null,
    treasuryAccountId: args.treasuryAccountId ?? null,
    paidAt: inserted[0].paid_at,
    actorUserId,
  });

  // 6. Re-derive the invoice (and the booking's payment axis) from the rows.
  const balance = await syncInvoiceBalance(manager, tenantId, invoiceId);

  // 7. Timeline entry on the visit.
  if (inv.appointmentId) {
    const history = manager.getRepository(AppointmentHistory);
    await history.save(
      history.create({
        appointment: { id: inv.appointmentId } as Appointment,
        tenant: { id: tenantId } as Tenant,
        changed_by: isUuid(actorUserId) ? actorUserId : undefined,
        // A payment may now be taken before the consultation ends: record the
        // visit's REAL status (unchanged), never a made-up COMPLETED.
        old_status: inv.appt_status ?? AppointmentStatus.COMPLETED,
        new_status: inv.appt_status ?? AppointmentStatus.COMPLETED,
        note: `Payment of ${amount.toFixed(2)} ${inv.currency} collected at the clinic (${method})`,
      }),
    );
  }

  return {
    paymentId,
    amount,
    method,
    paidAt: inserted[0].paid_at,
    ...tender,
    replay: false,
    balance,
  };
}

// ───────────────────────────── SPLIT PAYMENT ───────────────────────────── //

/** Cash, one line per card type, and bank transfer. */
export const MAX_SPLIT_LINES = 6;

export interface SplitPaymentLine {
  method: CounterPaymentMethod;
  amount: number;
  cardType?: CardType;
  amountReceived?: number;
  treasuryAccountId?: string;
  branchId?: string;
}

export interface SplitPaymentResult {
  splitGroupId: string;
  payments: CounterPaymentResult[];
  /** `true` when this idempotency key had already recorded this split. */
  replay: boolean;
  balance: InvoiceBalance;
}

/** Card lines, then bank transfer, then cash (see {@link recordSplitPayment}). */
const SPLIT_ORDER: Record<CounterPaymentMethod, number> = {
  card: 0,
  bank_transfer: 1,
  cash: 2,
};

const lineIdentity = (l: { method: string; cardType?: string | null }) =>
  `${l.method}:${l.cardType ?? ''}`;

/** Everything about a split that can be refused without reading the database. */
function assertSplitLines(lines: readonly SplitPaymentLine[]): void {
  const refuse = (message: string, reason: string): never => {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message,
      publicContext: { reason },
    });
  };
  if (lines.length < 2 || lines.length > MAX_SPLIT_LINES) {
    refuse(
      `A split payment needs between 2 and ${MAX_SPLIT_LINES} payment methods`,
      INVOICE_REFUSAL.SPLIT_INVALID_LINES,
    );
  }
  const seen = new Set<string>();
  for (const l of lines) {
    if (!(l.method in SPLIT_ORDER)) {
      refuse('Unknown payment method', INVOICE_REFUSAL.SPLIT_INVALID_LINES);
    }
    if (!(toCents(l.amount) > 0)) {
      refuse(
        'Every payment amount must be greater than zero',
        INVOICE_REFUSAL.INVALID_AMOUNT,
      );
    }
    if (
      (l.method === 'card') !== (l.cardType !== undefined) ||
      (l.method !== 'cash' && l.amountReceived !== undefined) ||
      (l.method === 'cash' && l.treasuryAccountId !== undefined)
    ) {
      refuse(
        'A card type applies to (and is required for) card payments, cash received to cash, and a bank account to card or bank transfer',
        INVOICE_REFUSAL.INVALID_TENDER,
      );
    }
    if (seen.has(lineIdentity(l))) {
      refuse(
        'The same payment method is listed twice',
        INVOICE_REFUSAL.SPLIT_DUPLICATE_METHOD,
      );
    }
    seen.add(lineIdentity(l));
  }
}

/** The group id is derived from the attempt, so a retry finds its own rows. */
function splitGroupIdOf(tenantId: string, idempotencyKey: string): string {
  const h = createHash('sha256')
    .update(`split:${tenantId}:${idempotencyKey}`)
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Settles an invoice's WHOLE outstanding balance with several payment methods.
 *
 * Each line is recorded by {@link recordCounterPayment} — the same payment row,
 * ledger row and treasury movement as a single payment — inside the caller's
 * transaction, so either every line is recorded or none is. What this adds:
 *
 *  - the lines must add up to the balance read under the invoice lock (the
 *    client states no total);
 *  - no method (card: card type) appears twice;
 *  - a named bank account must be this clinic's even before treasury tracking
 *    has started;
 *  - a retry with the same key and the same lines returns the recorded rows; the
 *    same key with anything else is a 409.
 *
 * Cash is recorded last, when the balance left is exactly the cash line, so the
 * counter rule "cash settles the whole remaining balance" holds unchanged and
 * the change is computed against the cash line.
 */
export async function recordSplitPayment(
  manager: EntityManager,
  args: {
    tenantId: string;
    invoiceId: string;
    lines: readonly SplitPaymentLine[];
    idempotencyKey: string;
    actorUserId: string | null;
    assertAccess?: (inv: { branchId: string | null }) => void | Promise<void>;
  },
): Promise<SplitPaymentResult> {
  const { tenantId, invoiceId, idempotencyKey, actorUserId } = args;
  assertSplitLines(args.lines);
  const lines = [...args.lines].sort(
    (a, b) =>
      SPLIT_ORDER[a.method] - SPLIT_ORDER[b.method] ||
      lineIdentity(a).localeCompare(lineIdentity(b)),
  );
  const splitGroupId = splitGroupIdOf(tenantId, idempotencyKey);
  // The first line carries the client's own key, so the unique index also turns
  // away a single payment (or another split) racing on the same key.
  const lineKey = (index: number) =>
    index === 0 ? idempotencyKey : `${idempotencyKey}#split${index + 1}`;

  const inv = await lockInvoice(manager, tenantId, invoiceId);
  if (args.assertAccess) await args.assertAccess({ branchId: inv.branchId });

  // 1. Replay of a split this key already recorded.
  const recorded: ExistingPayment[] = await manager.query(
    `SELECT "id", "invoiceId", "amount", "payment_method", "paid_at",
            "card_type", "amount_received", "split_group_id"
       FROM "payments" WHERE "tenantId" = $1 AND "split_group_id" = $2`,
    [tenantId, splitGroupId],
  );
  if (recorded.length > 0) {
    const signature = (
      method: string | null,
      cardType: string | null,
      amount: number | string,
      received: number | string | null,
    ) =>
      `${method}:${cardType ?? ''}:${toCents(amount)}:${received === null ? '' : toCents(received)}`;
    const stored = recorded
      .map((p) =>
        signature(p.payment_method, p.card_type, p.amount, p.amount_received),
      )
      .sort();
    const asked = lines
      .map((l) =>
        signature(
          l.method,
          l.cardType ?? null,
          l.amount,
          l.amountReceived ?? null,
        ),
      )
      .sort();
    if (
      recorded.some((p) => p.invoiceId !== invoiceId) ||
      stored.join('|') !== asked.join('|')
    ) {
      throw keyReused(
        'This Idempotency-Key was already used for a different payment',
      );
    }
    const balance = await syncInvoiceBalance(manager, tenantId, invoiceId);
    return {
      splitGroupId,
      replay: true,
      balance,
      payments: lines.map((l) => {
        const p = recorded.find(
          (r) =>
            lineIdentity({
              method: r.payment_method!,
              cardType: r.card_type,
            }) === lineIdentity(l),
        )!;
        const received =
          p.amount_received === null ? null : Number(p.amount_received);
        return {
          paymentId: p.id,
          amount: Number(p.amount),
          method: l.method,
          paidAt: p.paid_at,
          cardType: l.cardType ?? null,
          amountReceived: received,
          changeDue:
            received === null
              ? null
              : fromCents(toCents(received) - toCents(p.amount)),
          replay: true,
          balance,
        };
      }),
    };
  }
  for (let i = 0; i < lines.length; i++) {
    if (
      await findPaymentByKey(
        manager,
        tenantId,
        counterKey(tenantId, lineKey(i)),
      )
    ) {
      throw keyReused(
        'This Idempotency-Key was already used for a different payment',
      );
    }
  }

  // 2. The balance the lines must add up to, recomputed from the stored payments.
  const state = await syncInvoiceBalance(manager, tenantId, invoiceId);
  assertCollectable(inv.status, state);
  const allocatedCents = lines.reduce((s, l) => s + toCents(l.amount), 0);
  if (allocatedCents !== toCents(state.balanceDue)) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: 'The payment methods do not add up to the outstanding balance',
      publicContext: {
        reason: INVOICE_REFUSAL.SPLIT_TOTAL_MISMATCH,
        balanceDue: state.balanceDue,
        allocated: fromCents(allocatedCents),
      },
    });
  }
  for (const l of lines) {
    if (l.treasuryAccountId) {
      await resolveChosenAccount(
        manager,
        tenantId,
        l.treasuryAccountId,
        inv.currency,
        ['BANK'],
      );
    }
  }

  // 3. One ordinary payment per line, all in the caller's transaction. A mixed payment
  //    is taken in one place: the branch named on any line is the branch of them all.
  const branchId = lines.find((l) => l.branchId)?.branchId;
  const payments: CounterPaymentResult[] = [];
  for (const [i, line] of lines.entries()) {
    payments.push(
      await recordCounterPayment(manager, {
        tenantId,
        invoiceId,
        method: line.method,
        amount: line.amount,
        cardType: line.cardType,
        amountReceived: line.amountReceived,
        treasuryAccountId: line.treasuryAccountId,
        branchId: line.branchId ?? branchId,
        idempotencyKey: lineKey(i),
        splitGroupId,
        actorUserId,
      }),
    );
  }
  return {
    splitGroupId,
    payments,
    replay: false,
    balance: payments[payments.length - 1].balance,
  };
}

/**
 * Tenant-scoped: `payments.idempotency_key` is unique per tenant
 * (`UQ_payments_tenant_idempotency_key`), so the same key string may exist in
 * another clinic. Even though counter keys embed the tenant id, a key-only
 * lookup could return another clinic's payment whose client key happened to
 * spell this one.
 */
async function findPaymentByKey(
  manager: EntityManager,
  tenantId: string,
  key: string,
): Promise<ExistingPayment | null> {
  const rows: ExistingPayment[] = await manager.query(
    `SELECT "id", "invoiceId", "amount", "payment_method", "paid_at",
            "card_type", "amount_received", "split_group_id"
       FROM "payments" WHERE "tenantId" = $1 AND "idempotency_key" = $2 LIMIT 1`,
    [tenantId, key],
  );
  return rows[0] ?? null;
}

function isUuid(v: string | null | undefined): v is string {
  return (
    typeof v === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
  );
}

/**
 * Marks the invoice's PDF as stale: bumps `document_version` (the render
 * trigger) inside the caller's transaction. After the commit the caller
 * enqueues the render with the returned version (best effort).
 */
export async function bumpInvoiceDocumentVersion(
  manager: EntityManager,
  tenantId: string,
  invoiceId: string,
): Promise<number> {
  const rows: Array<{ document_version: number }> = await manager.query(
    `UPDATE "invoices" SET "document_version" = "document_version" + 1
      WHERE "id" = $1 AND "tenantId" = $2
      RETURNING "document_version"`,
    [invoiceId, tenantId],
  );
  // `UPDATE … RETURNING` through `query()` answers a `[rows, count]` tuple.
  const list = Array.isArray(rows[0])
    ? (rows[0] as unknown as typeof rows)
    : rows;
  return Number(list[0]?.document_version ?? 0);
}

/**
 * An online (Tap) payment that is not tied to a visit — e.g. a clinic-created
 * manual payment — still becomes an invoice, in the same model: one line for
 * the amount paid. Claims the payment atomically (`invoiceId IS NULL`), so a
 * redelivered outcome job can never issue a second invoice for it. Returns
 * null when the payment belongs to a visit (use the appointment path) or holds
 * no money.
 */
export async function issueInvoiceForStandalonePayment(
  manager: EntityManager,
  args: { tenantId: string; paymentId: string },
): Promise<IssuedInvoice | null> {
  const { tenantId, paymentId } = args;
  const [p]: Array<{
    id: string;
    amount: string;
    currency: string;
    status: string;
    invoiceId: string | null;
    appointmentId: string | null;
    branchId: string | null;
    customerId: string | null;
    clinic_name: string | null;
    clinic_phone: string | null;
    branch_name: string | null;
    branch_phone: string | null;
    patient_name: string | null;
  }> = await manager.query(
    `SELECT p."id", p."amount", p."currency", p."status", p."invoiceId",
            p."appointmentId", p."branchId", p."customerId",
            t."name" AS clinic_name, t."contact_phone" AS clinic_phone,
            b."name" AS branch_name, b."phone" AS branch_phone,
            c."full_name" AS patient_name
       FROM "payments" p
       JOIN "tenants" t ON t."id" = p."tenantId"
       LEFT JOIN "branches" b ON b."id" = p."branchId"
       LEFT JOIN "customers" c ON c."id" = p."customerId"
      WHERE p."id" = $1 AND p."tenantId" = $2 AND p."deleted_at" IS NULL
        FOR UPDATE OF p`,
    [paymentId, tenantId],
  );
  if (!p) return null;
  if (p.invoiceId) return { invoiceId: p.invoiceId, created: false };
  if (p.appointmentId) return null;
  if (!CAPTURED_PAYMENT_STATUSES.includes(p.status as PaymentStatus))
    return null;

  const snapshot: InvoiceSnapshot = {
    clinicName: p.clinic_name,
    clinicPhone: p.clinic_phone,
    branchName: p.branch_name,
    branchPhone: p.branch_phone,
    patientName: p.patient_name,
    doctorName: null,
  };
  const number = await nextInvoiceNumber(manager, tenantId);
  const [inv]: Array<{ id: string }> = await manager.query(
    `INSERT INTO "invoices"
       ("tenantId", "customerId", "branchId", "invoice_number", "currency",
        "total_amount", "subtotal_amount", "discount_amount", "status", "source",
        "payment_status", "issued_at", "snapshot")
     VALUES ($1, $2, $3, $4, $5, $6, $6, 0, '${InvoiceStatus.OPEN}',
             '${InvoiceSource.ONLINE_PAYMENT}', '${InvoicePaymentStatus.UNPAID}', now(), $7::jsonb)
     RETURNING "id"`,
    [
      tenantId,
      p.customerId,
      p.branchId,
      number,
      p.currency,
      p.amount,
      JSON.stringify(snapshot),
    ],
  );
  await manager.query(
    `INSERT INTO "invoice_items"
       ("invoiceId", "tenantId", "description", "quantity", "unit_price", "total_price")
     VALUES ($1, $2, 'Online payment', 1, $3, $3)`,
    [inv.id, tenantId, p.amount],
  );
  await manager.query(
    `UPDATE "payments" SET "invoiceId" = $1 WHERE "id" = $2 AND "tenantId" = $3`,
    [inv.id, paymentId, tenantId],
  );
  await applyInvoiceTax(manager, tenantId, inv.id);
  await syncInvoiceBalance(manager, tenantId, inv.id);
  await recordInvoiceObligation(manager, tenantId, inv.id);
  return { invoiceId: inv.id, created: true };
}
