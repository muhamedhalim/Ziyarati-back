import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, EntityManager } from 'typeorm';

import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentHistory } from '../../entities/Calendar&Appointments/AppointmentHistory';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import {
  AppointmentPaymentStatus,
  AppointmentStatus,
} from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { round2 } from '../../common/utils/money.util';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import {
  VISIT_PAYMENT_EVENT,
  VisitPaymentCollectedEvent,
} from '../../events/visit-payment.events';
import {
  COUNTER_PAYMENT_GATEWAY,
  CounterPaymentMethod,
  PAYMENT_PURPOSE,
  SETTLEMENT_MODE,
  TRANSACTION_TYPE,
} from '../payments/payments.constants';
import { COLLECTED_PAYMENT_STATUSES_SQL } from '../payments/payment-status-sql';
import {
  APPOINTMENT_AUDIT_ACTION,
  AppointmentAuditService,
} from './appointment-audit.service';

/** Why a visit's fee cannot be confirmed here — the machine-readable half of a 409/422. */
export const VISIT_PAYMENT_REFUSAL = {
  NOT_COMPLETED: 'VISIT_NOT_COMPLETED',
  INSURANCE: 'VISIT_COVERED_BY_INSURANCE',
  REFUNDED: 'VISIT_ALREADY_REFUNDED',
  NO_FEE: 'VISIT_HAS_NO_FEE',
} as const;

export interface VisitPaymentResult {
  appointmentId: string;
  /** NULL only for a legacy booking flagged PAID that has no payment row (never created here). */
  paymentId: string | null;
  paymentStatus: 'PAID';
  amount: number;
  currency: string;
  paidAt: Date | null;
  method: string | null;
  /** `true` when the visit was already paid and NOTHING was written by this call. */
  alreadyPaid: boolean;
}

interface LockedVisit {
  id: string;
  status: AppointmentStatus;
  payment_status: AppointmentPaymentStatus;
  total_amount: string | null;
  currency: string;
  branchId: string | null;
  customerId: string | null;
}

interface CapturedPayment {
  id: string;
  amount: string;
  currency: string;
  paid_at: Date | null;
  payment_method: string | null;
}

/**
 * "Mark as paid": the clinic confirms, at the counter, that a COMPLETED
 * visit's consultation fee was collected.
 *
 * ONE VISIT = ONE APPOINTMENT. The queue board is a view of appointments (a
 * queue entry is only an attendance marker for one), so the queue's and the
 * appointments page's buttons are the same call on the same row and cannot
 * record two payments for the same visit.
 *
 * Money is recorded in the EXISTING `payments` table (gateway `counter`),
 * never in a second sales table, so every payment report, the dashboard and
 * analytics see it with no extra plumbing.
 *
 * What makes it safe:
 *  - the AMOUNT and currency are read from the appointment's server-side price
 *    snapshot (`appointments.total_amount`); the request body has no such field;
 *  - the appointment row is locked `FOR UPDATE` for the whole transaction, so
 *    two concurrent confirmations serialise and the second sees the first;
 *  - an existing captured payment (counter OR online) turns the call into an
 *    idempotent read — no second row, no second sale;
 *  - `UQ_payments_counter_per_appointment` and the unique `idempotency_key`
 *    (`counter:<appointmentId>`) are the database backstops behind that check;
 *  - payment row, ledger row, appointment payment status and history commit
 *    together or not at all;
 *  - tenant and branch scope are enforced exactly as every other appointment
 *    write (a foreign or out-of-branch visit is a 404).
 */
@Injectable()
export class VisitPaymentService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly branchScope: BranchScopeService,
    private readonly audit: AppointmentAuditService,
    private readonly emitter: EventEmitter2,
  ) {}

  async markPaid(
    tenantId: string,
    appointmentId: string,
    actorUserId: string,
    opts: { method?: CounterPaymentMethod; note?: string } = {},
  ): Promise<VisitPaymentResult> {
    const method = opts.method ?? 'cash';
    let newPaymentId: string | null = null;
    let branchId: string | null = null;

    const result = await this.dataSource.transaction(async (manager) => {
      const visit = await this.lockVisit(manager, tenantId, appointmentId);
      branchId = visit.branchId;

      // 1. Already collected (counter or online)? Idempotent answer, no write.
      const existing = await this.findCaptured(manager, tenantId, appointmentId);
      if (existing) return this.toResult(visit, existing, true);

      // 2. Eligibility, in the order a person would fix them.
      if (visit.status !== AppointmentStatus.COMPLETED) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'Only a completed visit can be marked as paid',
          publicContext: { reason: VISIT_PAYMENT_REFUSAL.NOT_COMPLETED },
        });
      }
      if (visit.payment_status === AppointmentPaymentStatus.INSURANCE) {
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'This visit is handled through the patient’s insurance, so no fee is collected here',
          publicContext: { reason: VISIT_PAYMENT_REFUSAL.INSURANCE },
        });
      }
      if (
        visit.payment_status === AppointmentPaymentStatus.REFUNDED ||
        visit.payment_status === AppointmentPaymentStatus.PARTIALLY_REFUNDED
      ) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'This visit’s payment was refunded and cannot be re-collected here',
          publicContext: { reason: VISIT_PAYMENT_REFUSAL.REFUNDED },
        });
      }
      const amount = round2(Number(visit.total_amount ?? 0));
      if (!(amount > 0)) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'This visit has no consultation fee to collect',
          publicContext: { reason: VISIT_PAYMENT_REFUSAL.NO_FEE },
        });
      }

      // 3. A still-open ONLINE attempt for this visit must not stay payable
      //    after the clinic took the money. (A late webhook for it is raised
      //    by the existing reconciliation as a duplicate capture for a person.)
      await manager.query(
        `UPDATE "payments"
            SET status = 'FAILED',
                failure_reason = 'Paid at the clinic counter'
          WHERE "tenantId" = $1 AND "appointmentId" = $2 AND status = 'PENDING'`,
        [tenantId, appointmentId],
      );

      // 4. The payment. Everything comes from the DB row above, never the client.
      const inserted: {
        id: string;
        paid_at: Date;
      }[] = await manager.query(
        `INSERT INTO "payments"
           ("tenantId", "branchId", "appointmentId", "customerId",
            "amount", "currency", "status", "gateway", "idempotency_key",
            "gateway_fee", "platform_fee", "net_amount", "payment_method",
            "purpose", "settlement_mode", "fees_reconciled_at", "metadata", "paid_at")
         VALUES ($1, $2, $3, $4, $5, $6, 'PAID', $7, $8,
                 0, 0, $5, $9, $10, $11, now(), $12::jsonb, now())
         ON CONFLICT DO NOTHING
         RETURNING "id", "paid_at"`,
        [
          tenantId,
          visit.branchId,
          appointmentId,
          visit.customerId,
          amount,
          visit.currency,
          COUNTER_PAYMENT_GATEWAY,
          `${COUNTER_PAYMENT_GATEWAY}:${appointmentId}`,
          method,
          PAYMENT_PURPOSE.BOOKING,
          SETTLEMENT_MODE.NONE,
          JSON.stringify({
            collectedByUserId: actorUserId,
            source: 'counter',
            ...(opts.note ? { note: opts.note } : {}),
          }),
        ],
      );

      if (inserted.length === 0) {
        // A database constraint (not the lock) turned this away: someone else's
        // row for this visit exists. Answer with it — still exactly one payment.
        const winner = await this.findCaptured(manager, tenantId, appointmentId);
        if (winner) return this.toResult(visit, winner, true);
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'A payment for this visit already exists but is not collected',
        });
      }
      const paymentId = inserted[0].id;
      newPaymentId = paymentId;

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
          JSON.stringify({ source: 'counter', method, collectedByUserId: actorUserId }),
        ],
      );

      // 6. The booking's payment axis, plus the timeline entry.
      await manager.update(
        Appointment,
        { id: appointmentId, tenant: { id: tenantId } },
        { payment_status: AppointmentPaymentStatus.PAID },
      );
      const history = manager.getRepository(AppointmentHistory);
      await history.save(
        history.create({
          appointment: { id: appointmentId } as Appointment,
          tenant: { id: tenantId } as Tenant,
          changed_by: actorUserId,
          old_status: AppointmentStatus.COMPLETED,
          new_status: AppointmentStatus.COMPLETED,
          note: `Payment collected at the clinic (${method})`,
        }),
      );

      return this.toResult(
        visit,
        {
          id: paymentId,
          amount: String(amount),
          currency: visit.currency,
          paid_at: inserted[0].paid_at,
          payment_method: method,
        },
        false,
      );
    });

    if (newPaymentId) {
      await this.audit.record(
        APPOINTMENT_AUDIT_ACTION.PAYMENT_COLLECTED,
        tenantId,
        appointmentId,
        { paymentId: newPaymentId, amount: result.amount, currency: result.currency, method },
        { actorUserId, branchId },
      );
      this.emitter.emit(
        VISIT_PAYMENT_EVENT.COLLECTED,
        new VisitPaymentCollectedEvent(tenantId, appointmentId, newPaymentId),
      );
    }
    return result;
  }

  // ───────────────────────────── internals ───────────────────────────────── //

  /** Locks the visit row and applies the same tenant + branch visibility as every appointment write. */
  private async lockVisit(
    manager: EntityManager,
    tenantId: string,
    appointmentId: string,
  ): Promise<LockedVisit> {
    const rows: LockedVisit[] = await manager.query(
      `SELECT "id", "status", "payment_status", "total_amount", "currency",
              "branchId", "customerId"
         FROM "appointments"
        WHERE "id" = $1 AND "tenantId" = $2
          FOR UPDATE`,
      [appointmentId, tenantId],
    );
    const visit = rows[0];
    const scope = visit ? await this.branchScope.resolveCurrent(tenantId) : null;
    // 404 for "not yours" exactly like a missing row: existence must not leak.
    if (!visit || !scope || !this.branchScope.isAllowed(scope, visit.branchId ?? undefined)) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Appointment not found' });
    }
    return visit;
  }

  /** The visit's payment that still holds money — counter or online, partially refunded included. */
  private async findCaptured(
    manager: EntityManager,
    tenantId: string,
    appointmentId: string,
  ): Promise<CapturedPayment | null> {
    const rows: CapturedPayment[] = await manager.query(
      `SELECT "id", "amount", "currency", "paid_at", "payment_method"
         FROM "payments"
        WHERE "tenantId" = $1 AND "appointmentId" = $2
          AND "deleted_at" IS NULL
          AND "status" IN (${COLLECTED_PAYMENT_STATUSES_SQL})
        ORDER BY "paid_at" ASC NULLS LAST
        LIMIT 1`,
      [tenantId, appointmentId],
    );
    return rows[0] ?? null;
  }

  private toResult(
    visit: LockedVisit,
    p: CapturedPayment,
    alreadyPaid: boolean,
  ): VisitPaymentResult {
    return {
      appointmentId: visit.id,
      paymentId: p.id,
      paymentStatus: 'PAID',
      amount: round2(Number(p.amount)),
      currency: p.currency,
      paidAt: p.paid_at,
      method: p.payment_method,
      alreadyPaid,
    };
  }
}

