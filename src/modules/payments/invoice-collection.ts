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
import {
  CAPTURED_PAYMENT_STATUSES,
  CAPTURED_PAYMENT_STATUSES_SQL,
  COLLECTED_PAYMENT_STATUSES_SQL,
  NET_COLLECTED_SQL,
} from './payment-status-sql';
import {
  COUNTER_PAYMENT_GATEWAY,
  CounterPaymentMethod,
  PAYMENT_PURPOSE,
  SETTLEMENT_MODE,
  TRANSACTION_TYPE,
} from './payments.constants';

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

/** The pure collection-state rule (see the plan's transition table). */
export function derivePaymentStatus(input: {
  totalCents: number;
  netCents: number;
  anyRefund: boolean;
  insured: boolean;
}): InvoicePaymentStatus {
  const { totalCents, netCents, anyRefund, insured } = input;
  if (insured && netCents === 0 && !anyRefund) {
    return InvoicePaymentStatus.INSURANCE;
  }
  if (netCents >= totalCents && !(anyRefund && netCents === 0)) {
    return InvoicePaymentStatus.PAID;
  }
  if (anyRefund) {
    return netCents > 0
      ? InvoicePaymentStatus.PARTIALLY_REFUNDED
      : InvoicePaymentStatus.REFUNDED;
  }
  return netCents > 0
    ? InvoicePaymentStatus.PARTIALLY_PAID
    : InvoicePaymentStatus.UNPAID;
}

/** Outstanding amount in cents: only an unpaid / partly paid invoice has one. */
export function balanceDueCents(
  status: InvoicePaymentStatus,
  totalCents: number,
  netCents: number,
): number {
  return status === InvoicePaymentStatus.UNPAID ||
    status === InvoicePaymentStatus.PARTIALLY_PAID
    ? Math.max(totalCents - netCents, 0)
    : 0;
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
  const year = new Date().getFullYear();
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

  const [agg]: Array<{ net: string; refunded: boolean }> = await manager.query(
    `SELECT COALESCE(SUM(CASE WHEN p."status" IN (${COLLECTED_PAYMENT_STATUSES_SQL})
                              THEN ${NET_COLLECTED_SQL} ELSE 0 END), 0) AS net,
            COALESCE(BOOL_OR(p."refunded_amount" > 0), false) AS refunded
       FROM "payments" p
      WHERE p."tenantId" = $1 AND p."invoiceId" = $2 AND p."deleted_at" IS NULL
        AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})`,
    [tenantId, invoiceId],
  );

  const totalCents = toCents(inv.total_amount);
  const netCents = toCents(agg.net);
  const paymentStatus = derivePaymentStatus({
    totalCents,
    netCents,
    anyRefund: agg.refunded,
    insured: inv.appt_payment_status === AppointmentPaymentStatus.INSURANCE,
  });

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
            "paid_at" = CASE WHEN $4::text = 'PAID' THEN COALESCE("paid_at", now()) ELSE NULL END
      WHERE "id" = $1 AND "tenantId" = $2`,
    [invoiceId, tenantId, fromCents(netCents), paymentStatus, status],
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
    balanceDue: fromCents(balanceDueCents(paymentStatus, totalCents, netCents)),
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

  // Sets the real payment_status (insured / zero-fee / money already taken).
  await syncInvoiceBalance(manager, tenantId, invoiceId);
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
}

/**
 * Records ONE counter payment (cash / in-clinic card) against an invoice.
 * Under the invoice row lock, so concurrent instalments serialise and the
 * balance check below always sees the previous one.
 *
 *  - the same `idempotencyKey` replays the original payment; reusing it for a
 *    different amount / method / invoice is a 409;
 *  - an insured, void, fully paid or refunded invoice is refused;
 *  - an amount ≤ 0 or above the outstanding balance is refused (no overpayment
 *    concept exists in this architecture).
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
    /** Branch / ownership check, run on the locked invoice before anything is written. */
    assertAccess?: (inv: { branchId: string | null }) => void | Promise<void>;
  },
): Promise<CounterPaymentResult> {
  const { tenantId, invoiceId, method, idempotencyKey, actorUserId } = args;
  const amountCents = toCents(args.amount);
  const key = `${COUNTER_PAYMENT_GATEWAY}:${tenantId}:${idempotencyKey}`;

  const inv = await lockInvoice(manager, tenantId, invoiceId);
  if (args.assertAccess) await args.assertAccess({ branchId: inv.branchId });

  // 1. Replay of a payment this key already recorded.
  const replay = await findPaymentByKey(manager, key);
  if (replay) {
    if (
      replay.invoiceId !== invoiceId ||
      toCents(replay.amount) !== amountCents ||
      replay.payment_method !== method
    ) {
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
      replay: true,
      balance: await syncInvoiceBalance(manager, tenantId, invoiceId),
    };
  }

  // 2. Eligibility — on the freshly recomputed state (adopts online money).
  const state = await syncInvoiceBalance(manager, tenantId, invoiceId);
  if (inv.status === InvoiceStatus.VOID) {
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
  if (!(amountCents > 0)) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: 'The payment amount must be greater than zero',
      publicContext: { reason: INVOICE_REFUSAL.INVALID_AMOUNT },
    });
  }
  const balanceCents = toCents(state.balanceDue);
  if (amountCents > balanceCents) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: 'The payment is more than the outstanding balance',
      publicContext: {
        reason: INVOICE_REFUSAL.AMOUNT_EXCEEDS_BALANCE,
        balanceDue: state.balanceDue,
      },
    });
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
        "paid_at", "collected_by_user_id")
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'PAID', $8, $9,
             0, 0, $6, $10, $11, $12, now(), $13::jsonb, now(), $14)
     ON CONFLICT DO NOTHING
     RETURNING "id", "paid_at"`,
    [
      tenantId,
      inv.branchId,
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
    ],
  );
  if (inserted.length === 0) {
    // The unique key turned us away (a concurrent identical request won).
    const winner = await findPaymentByKey(manager, key);
    if (
      winner &&
      winner.invoiceId === invoiceId &&
      toCents(winner.amount) === amountCents &&
      winner.payment_method === method
    ) {
      return {
        paymentId: winner.id,
        amount,
        method,
        paidAt: winner.paid_at,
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
      }),
    ],
  );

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
    replay: false,
    balance,
  };
}

async function findPaymentByKey(
  manager: EntityManager,
  key: string,
): Promise<ExistingPayment | null> {
  const rows: ExistingPayment[] = await manager.query(
    `SELECT "id", "invoiceId", "amount", "payment_method", "paid_at"
       FROM "payments" WHERE "idempotency_key" = $1 LIMIT 1`,
    [key],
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
  await syncInvoiceBalance(manager, tenantId, inv.id);
  return { invoiceId: inv.id, created: true };
}
