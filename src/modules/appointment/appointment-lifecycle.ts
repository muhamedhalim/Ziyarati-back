import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, EntityManager } from 'typeorm';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentNote } from '../../entities/Calendar&Appointments/AppointmentNote';
import { AppointmentReschedule } from '../../entities/Calendar&Appointments/AppointmentReschedule';
import { AppointmentCancellation } from '../../entities/Calendar&Appointments/AppointmentCancellation';
import { AppointmentActionOrigin } from '../../entities/enums';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { User } from '../../entities/Auth&RBAC/User';
import {
  AppointmentStatus,
  AppointmentPaymentStatus,
} from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { assertFollowUpDate } from './follow-up-date.util';
import { AvailabilityService } from '../scheduling/availability.service';
import { parseInstantInZone, resolveZone } from '../scheduling/timezone.util';
import { OWN_STAFF_SETTABLE_APPOINTMENT_STATUSES } from '../../rbac/rbac.constants';
import { StaffScopeService } from '../../core/staff-scope/staff-scope.service';
import { ChangeAppointmentStatusDto } from './dto/change-appointment-status.dto';
import { CancelAppointmentDto } from './dto/cancel-appointment.dto';
import { RescheduleAppointmentDto } from './dto/reschedule-appointment.dto';
import { AddAppointmentNoteDto } from './dto/add-appointment-note.dto';
import { recordCompensationForCompletedVisit } from '../staff/compensation/compensation-earning';
import {
  closeLiveQueueEntry,
  startLiveQueueEntry,
} from '../patient-queue/queue-entry-close';
import { APPOINTMENT_AUDIT_ACTION } from './appointment-audit.service';
import {
  AppointmentCancelledEvent,
  AppointmentRescheduledEvent,
} from '../../events/appointment.events';
import {
  CAPTURED_PAYMENT_STATUSES_SQL,
  COLLECTED_PAYMENT_STATUSES_SQL,
  inFlightPaymentWindowMinutes,
} from '../payments/payment-status-sql';
import { TERMINAL_STATUSES } from './appointment.shared';
import { AppointmentWriteSupport } from './appointment-write-support';
import { AppointmentReads } from './appointment-reads';

/**
 * Lifecycle writes: status changes, follow-up, cancel, reschedule, notes,
 * the payment outcome, expiry of unpaid bookings and removal.
 *
 * Part of `AppointmentsService`, moved out verbatim (audit P-03): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AppointmentLifecycle {
  constructor(
    private readonly dataSource: DataSource,
    private readonly availability: AvailabilityService,
    private readonly emitter: EventEmitter2,
    private readonly staffScope: StaffScopeService,
    private readonly logger: Logger,
    private readonly support: AppointmentWriteSupport,
    private readonly reads: AppointmentReads,
  ) {}

  async changeStatus(
    tenantId: string,
    userId: string,
    id: string,
    dto: ChangeAppointmentStatusDto,
  ): Promise<Appointment> {
    if (dto.status === AppointmentStatus.CANCELLED) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Use the cancel endpoint to cancel an appointment',
      });
    }

    let previousStatus: AppointmentStatus | undefined;
    await this.dataSource.transaction(async (manager) => {
      previousStatus = await this.applyStatusChangeInTx(
        manager,
        tenantId,
        userId,
        id,
        dto,
      );
    });

    return this.afterStatusChange(
      tenantId,
      userId,
      id,
      dto.status,
      previousStatus,
    );
  }

  /**
   * The transactional half of a status change: lock, scope checks, transition,
   * `completed_at`, the sale, closing the visit's live queue entry, status log
   * and history. Public so the visit checkout can run the SAME logic inside its
   * own transaction (invoice + payment + completion commit together). Returns
   * the previous status. Never emits events — call {@link afterStatusChange}
   * after the transaction commits.
   */
  async applyStatusChangeInTx(
    manager: EntityManager,
    tenantId: string,
    userId: string,
    id: string,
    dto: ChangeAppointmentStatusDto,
  ): Promise<AppointmentStatus> {
    const appointment = await this.support.loadForWrite(manager, tenantId, id);

    // A provider (doctor: `appointments.status.update` without
    // `appointments.update`/`appointments.read`) may only drive appointments
    // assigned to them — the assigned `appointment.staff` is the source of
    // truth. 404 for anyone else's, exactly like the own-scoped read. Not in
    // `loadForWrite`: cancel/reschedule/update share that chokepoint and
    // must not change behaviour. A non-confined caller (nurse, receptionist,
    // owner, a worker with no principal) costs nothing here.
    const ownScoped = await this.staffScope.assertMayDriveAppointment(
      tenantId,
      appointment.staff?.id,
    );
    // A confined provider drives the clinical lifecycle only. Manual
    // CONFIRMED is excluded: this method never touches `payment_status`, so
    // it would let a provider confirm a PENDING_PAYMENT booking unpaid.
    if (
      ownScoped &&
      !OWN_STAFF_SETTABLE_APPOINTMENT_STATUSES.includes(dto.status)
    ) {
      throw new AppError(ErrorCode.FORBIDDEN, {
        message: `You may only set an appointment to ${OWN_STAFF_SETTABLE_APPOINTMENT_STATUSES.join(', ')}`,
      });
    }

    this.support.assertTransition(appointment.status, dto.status);

    const previous = appointment.status;
    appointment.status = dto.status;
    // The anchor `ReviewRequestListener` computes post-visit review-request
    // delays from — the actual end of the consultation, not `created_at`.
    // Set once: COMPLETED is terminal (see TERMINAL_STATUSES), so this
    // never changes after today.
    if (dto.status === AppointmentStatus.COMPLETED) {
      appointment.completed_at = new Date();
    }
    await manager.getRepository(Appointment).save(appointment);
    // D1 (2026-11-08): a SALE is recognised when the visit is completed —
    // same transaction, so a completed visit and its sale commit together.
    if (dto.status === AppointmentStatus.COMPLETED) {
      await this.support.recordSale(manager, tenantId, appointment.id, userId);
      // Spec 018 (T095): the doctor's earnings for the visit, in the same
      // transaction — a visit is never completed without its compensation entries.
      await recordCompensationForCompletedVisit(
        manager,
        tenantId,
        appointment.id,
        userId,
      );
      // The visit is over: its live row leaves the queue board with it.
      await closeLiveQueueEntry(manager, tenantId, appointment.id);
    }
    // Starting the consultation ends the patient's wait, whichever door it
    // came through: the checked-in queue entry follows in this transaction
    // (a no-op when the queue's own Start already claimed it).
    if (dto.status === AppointmentStatus.IN_PROGRESS) {
      await startLiveQueueEntry(manager, tenantId, appointment.id);
    }

    await this.support.writeStatusLog(
      manager,
      tenantId,
      appointment,
      dto.status,
      userId,
    );
    await this.support.writeHistory(
      manager,
      tenantId,
      appointment,
      previous,
      dto.status,
      userId,
      dto.note ?? `Status changed ${previous} → ${dto.status}`,
    );
    return previous;
  }

  /** The post-commit half of a status change: re-read, audit, emit the event. */
  async afterStatusChange(
    tenantId: string,
    userId: string,
    id: string,
    status: AppointmentStatus,
    previousStatus: AppointmentStatus | undefined,
  ): Promise<Appointment> {
    const updated = await this.reads.findOne(tenantId, id);
    await this.support.recordAudit(
      APPOINTMENT_AUDIT_ACTION.STATUS_CHANGED,
      tenantId,
      updated,
      userId,
      // `before.status` is what makes this row answer "what changed" — the
      // read projection surfaces the changed KEY NAMES from before/after.
      { before: { status: previousStatus } },
    );
    this.support.emitStatusEvent(tenantId, updated, status);
    return updated;
  }

  // ───────────────────────── Follow-up due date ──────────────────────────── //

  /**
   * A clinician sets (or clears) the date the patient should come back by.
   *
   * Only a COMPLETED appointment can carry one, only a person sets it (the
   * "medical follow-up" rule never infers a date), and a provider confined to their
   * own patients can only touch appointments assigned to them (404 otherwise, like
   * every other write here). The date is a calendar date in the BRANCH's zone, so
   * "today" is the clinic's today, and it cannot be in the past or years away.
   */
  async setFollowUp(
    tenantId: string,
    userId: string,
    id: string,
    dueOn: string | null,
  ): Promise<{
    id: string;
    followUpDueOn: string | null;
    followUpSetAt: Date | null;
  }> {
    let before: string | null = null;
    let setAt: Date | null = null;
    let audited!: Appointment;
    await this.dataSource.transaction(async (manager) => {
      const appointment = await this.support.loadForWrite(
        manager,
        tenantId,
        id,
      );
      await this.staffScope.assertMayDriveAppointment(
        tenantId,
        appointment.staff?.id,
      );
      if (appointment.status !== AppointmentStatus.COMPLETED) {
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'A follow-up date can only be set on a completed appointment',
        });
      }
      if (dueOn !== null) {
        assertFollowUpDate(
          dueOn,
          appointment.branch?.timezone ?? appointment.booked_timezone,
        );
      }
      before = appointment.follow_up_due_on ?? null;
      setAt = dueOn === null ? null : new Date();
      await manager.getRepository(Appointment).update(
        { id, tenant: { id: tenantId } },
        {
          follow_up_due_on: dueOn,
          follow_up_set_by: dueOn === null ? null : ({ id: userId } as never),
          follow_up_set_at: setAt,
        },
      );
      audited = appointment;
    });

    await this.support.recordAudit(
      APPOINTMENT_AUDIT_ACTION.FOLLOW_UP_SET,
      tenantId,
      audited,
      userId,
      {
        // The date only — never a note or a reason.
        after: { followUpDueOn: dueOn },
        before: { followUpDueOn: before },
      },
    );
    return { id, followUpDueOn: dueOn, followUpSetAt: setAt };
  }

  // ─────────────────────────── Cancellation ──────────────────────────────── //

  async cancel(
    tenantId: string,
    userId: string | null,
    id: string,
    dto: CancelAppointmentDto,
    origin: AppointmentActionOrigin = AppointmentActionOrigin.STAFF,
    options: { upcomingOnly?: boolean } = {},
  ): Promise<Appointment> {
    let previousStatus: AppointmentStatus | undefined;
    let bookedAt: Date | undefined;
    await this.dataSource.transaction(async (manager) => {
      const appointment = await this.support.loadForWrite(
        manager,
        tenantId,
        id,
      );

      if (options.upcomingOnly && !(appointment.start_at > new Date())) {
        throw new AppError(ErrorCode.FORBIDDEN, {
          message: 'Only an upcoming appointment can be cancelled now',
        });
      }

      if (TERMINAL_STATUSES.includes(appointment.status)) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: `Appointment cannot be cancelled from status "${appointment.status}"`,
        });
      }

      if (
        dto.refundAmount !== undefined &&
        dto.refundAmount !== null &&
        appointment.total_amount !== null &&
        appointment.total_amount !== undefined &&
        dto.refundAmount > Number(appointment.total_amount)
      ) {
        throw new AppError(ErrorCode.BAD_REQUEST, {
          message: 'refundAmount cannot exceed the appointment total.',
        });
      }

      // What the patient's ONLINE payments still hold (collected minus already refunded).
      // The appointment total is only what was ASKED; the amount actually paid can be
      // lower (deposit, a part-refunded payment) or unknown (total null) — SEC-09 / R-07.
      let onlineCollected = 0;
      let heldOnline = 0;
      if (dto.refundAmount && dto.refundAmount > 0) {
        const [held] = (await manager.query(
          `SELECT COUNT(*)::int AS n, COALESCE(SUM("amount" - "refunded_amount"), 0) AS held
             FROM payments
            WHERE "appointmentId" = $1 AND status IN (${COLLECTED_PAYMENT_STATUSES_SQL})`,
          [appointment.id],
        )) ?? [{}];
        onlineCollected = Number(held?.n ?? 0);
        heldOnline = Number(held?.held ?? 0);
        if (onlineCollected > 0 && dto.refundAmount > heldOnline) {
          throw new AppError(ErrorCode.BAD_REQUEST, {
            message:
              'refundAmount cannot exceed the amount still held from the patient’s payments.',
          });
        }
        // Nothing was ever collected (no online payment, and not marked paid): there is
        // nothing to refund, and recording one would mark an unpaid booking REFUNDED.
        if (
          onlineCollected === 0 &&
          appointment.payment_status === AppointmentPaymentStatus.UNPAID
        ) {
          throw new AppError(ErrorCode.BAD_REQUEST, {
            message: 'This appointment has no payment to refund.',
          });
        }
      }

      const previous = appointment.status;
      previousStatus = previous;
      bookedAt = appointment.created_at;
      appointment.status = AppointmentStatus.CANCELLED;
      // Reflect a recorded refund on the payment axis — but only when no ONLINE payment
      // backs this booking. If one does, "refunded" must come from a refund that really
      // moved money (the Refunds flow updates the booking when it completes); writing it
      // here would mark a payment REFUNDED that the clinic was never refunded (FIN-P2).
      if (dto.refundAmount && dto.refundAmount > 0 && onlineCollected === 0) {
        appointment.payment_status =
          appointment.total_amount &&
          dto.refundAmount < appointment.total_amount
            ? AppointmentPaymentStatus.PARTIALLY_REFUNDED
            : AppointmentPaymentStatus.REFUNDED;
      }
      await manager.getRepository(Appointment).save(appointment);

      await manager.getRepository(AppointmentCancellation).save(
        manager.getRepository(AppointmentCancellation).create({
          appointment: { id: appointment.id } as Appointment,
          tenant: { id: tenantId } as Tenant,
          reason: dto.reason,
          // Patient-initiated (T029): no staff actor — nullable relation,
          // so omitting it entirely (not a placeholder id) is correct.
          cancelled_by: userId ? ({ id: userId } as User) : undefined,
          refund_amount: dto.refundAmount,
          origin,
        }),
      );

      await this.support.writeStatusLog(
        manager,
        tenantId,
        appointment,
        AppointmentStatus.CANCELLED,
        userId,
      );
      await this.support.writeHistory(
        manager,
        tenantId,
        appointment,
        previous,
        AppointmentStatus.CANCELLED,
        userId,
        dto.reason ? `Cancelled: ${dto.reason}` : 'Cancelled',
      );
    });

    await this.support.releaseBookingUnit(tenantId, bookedAt);
    const cancelled = await this.reads.findOne(tenantId, id);
    // STAFF origin only — a patient cancelling through their signed link goes
    // through `PatientCancellationService`, which records
    // `appointment.cancelled_by_patient` itself. Emitting here too would show
    // one cancellation twice.
    if (origin === AppointmentActionOrigin.STAFF || userId) {
      await this.support.recordAudit(
        APPOINTMENT_AUDIT_ACTION.CANCELLED,
        tenantId,
        cancelled,
        userId,
        {
          before: { status: previousStatus },
          // The reason is staff-authored free text about the booking, not
          // about the patient — and it is what makes a cancellation
          // reviewable at all. Never the refund amount or any payment detail.
          after: { reason: dto.reason ?? null },
        },
      );
    }
    this.emitter.emit(
      AppointmentCancelledEvent.eventName,
      new AppointmentCancelledEvent(
        tenantId,
        cancelled.id,
        cancelled.customer!.id,
        dto.reason,
      ),
    );
    return cancelled;
  }

  // ─────────────────────────── Reschedule ────────────────────────────────── //

  async reschedule(
    tenantId: string,
    userId: string | null,
    id: string,
    dto: RescheduleAppointmentDto,
    origin: AppointmentActionOrigin = AppointmentActionOrigin.STAFF,
  ): Promise<Appointment> {
    // Spec 014 (Clinic Platform Completion) — T159 (US9, FR-W005): captured
    // in this outer scope (not just inside the transaction closure below) so
    // the freed-slot snapshot survives past `await this.dataSource
    // .transaction(...)` and can ride on `AppointmentRescheduledEvent` — by
    // the time that event is emitted below, `appointment.start_at`/`end_at`
    // already hold the NEW time.
    let freedSlot:
      | { startAt: Date; endAt: Date; branchId: string; staffId: string }
      | undefined;

    await this.support.windowWriteTransaction(async (manager) => {
      const appointment = await this.support.loadForWrite(
        manager,
        tenantId,
        id,
      );
      this.support.assertNotTerminal(appointment, 'rescheduled');

      const oldStart = appointment.start_at;
      const oldEnd = appointment.end_at;
      const durationMs = oldEnd.getTime() - oldStart.getTime();
      freedSlot = {
        startAt: oldStart,
        endAt: oldEnd,
        branchId: appointment.branch.id,
        staffId: appointment.staff.id,
      };

      // Zone-less inputs are the booking's local wall clock (branch zone, then
      // the snapshot taken at booking time); offset/`Z` inputs are absolute.
      const inputZone = resolveZone(
        appointment.branch?.timezone,
        appointment.booked_timezone,
      );
      const newStart = parseInstantInZone(dto.newStartAt, inputZone);
      const newEnd = dto.newEndAt
        ? parseInstantInZone(dto.newEndAt, inputZone)
        : new Date(newStart.getTime() + durationMs);
      // GAP-19: moving an appointment into the past is never a patient or
      // assistant intent. Staff keep the deliberate backdating that `create`
      // also permits them.
      this.support.assertChronological(
        newStart,
        newEnd,
        origin === AppointmentActionOrigin.PATIENT,
      );

      // Re-validate the NEW window through the single availability engine
      // (working hours, slots, blocks, holidays, time off, conflicts) inside the
      // transaction, excluding this appointment from its own occupancy check.
      await this.availability.assertBookable(
        tenantId,
        appointment.branch.id,
        appointment.staff.id,
        newStart,
        newEnd,
        {
          excludeAppointmentId: appointment.id,
          manager,
          // A PATIENT move (portal, action link, WhatsApp assistant) is only
          // ever offered positive-availability slots (`publicWindows` /
          // `check_availability`), so it may only land on one. Staff keep the
          // permissive default. No horizon here: the portal's own slot list is
          // not anchored at today.
          ...(origin === AppointmentActionOrigin.PATIENT
            ? {
                requirePositiveAvailability: true,
                enforceBookingHorizon: false,
              }
            : {}),
        },
      );

      appointment.start_at = newStart;
      appointment.end_at = newEnd;
      // Legacy rows predate the zone snapshot (NULL); pin it now so every later
      // render/check of this booking reads the same wall clock.
      if (!appointment.booked_timezone) appointment.booked_timezone = inputZone;
      await manager.getRepository(Appointment).save(appointment);

      // Audit row (entity carries reason + actor; slots are out of scope here).
      await manager.getRepository(AppointmentReschedule).save(
        manager.getRepository(AppointmentReschedule).create({
          appointment: { id: appointment.id } as Appointment,
          tenant: { id: tenantId } as Tenant,
          reason: dto.reason,
          // Patient-initiated (T029): no staff actor — same reasoning as cancel() above.
          rescheduled_by: userId ? ({ id: userId } as User) : undefined,
          origin,
        }),
      );

      await this.support.writeHistory(
        manager,
        tenantId,
        appointment,
        appointment.status,
        appointment.status,
        userId,
        `Rescheduled ${oldStart.toISOString()} → ${newStart.toISOString()}` +
          (dto.reason ? ` (${dto.reason})` : ''),
      );
    });

    const rescheduled = await this.reads.findOne(tenantId, id);
    // STAFF origin only — the patient-facing path records
    // `appointment.rescheduled_by_patient` itself (same reasoning as cancel).
    // An identified actor (the assistant's bot user acting for a patient, GAP-18)
    // is still audited here; a signed-link patient has no actor and audits itself.
    if (origin === AppointmentActionOrigin.STAFF || userId) {
      await this.support.recordAudit(
        APPOINTMENT_AUDIT_ACTION.RESCHEDULED,
        tenantId,
        rescheduled,
        userId,
        { before: { startAt: freedSlot?.startAt?.toISOString() } },
      );
    }
    this.emitter.emit(
      AppointmentRescheduledEvent.eventName,
      new AppointmentRescheduledEvent(
        tenantId,
        rescheduled.id,
        rescheduled.customer!.id,
        rescheduled.start_at,
        freedSlot?.startAt,
        freedSlot?.endAt,
        freedSlot?.branchId,
        freedSlot?.staffId,
      ),
    );
    return rescheduled;
  }

  // ───────────────────────────── Notes ───────────────────────────────────── //

  async addNote(
    tenantId: string,
    userId: string,
    id: string,
    dto: AddAppointmentNoteDto,
  ): Promise<AppointmentNote> {
    // SEC-02 — tenant AND branch scoped (404 for a sibling branch's record),
    // via the same chokepoint every other appointment write goes through.
    return this.dataSource.transaction(async (manager) => {
      await this.support.loadForWrite(manager, tenantId, id);

      const notes = manager.getRepository(AppointmentNote);
      const note = notes.create({
        appointment: { id } as Appointment,
        tenant: { id: tenantId } as Tenant,
        user: { id: userId } as User,
        content: dto.content,
      });
      return notes.save(note);
    });
  }

  /**
   * Reflect a VERIFIED payment outcome on the booking. Invoked by the payment
   * domain events (webhook / verify / reconciliation) — never from client
   * input, and never from a browser redirect. Idempotent: redelivering an
   * outcome the booking already reflects is a no-op.
   *
   * 'paid' → payment axis PAID and, while the scheduling status is still
   * PENDING_PAYMENT, it advances to CONFIRMED — a booking is confirmed ONLY by
   * verified payment. Refund outcomes touch the payment axis alone (the
   * scheduling status is a business decision handled via cancel/status APIs).
   */
  async applyPaymentOutcome(
    tenantId: string,
    appointmentId: string,
    outcome: 'paid' | 'refunded' | 'partially_refunded',
    /**
     * The staff actor, if any — and a payment-driven change has none. NULL, NOT a
     * descriptive placeholder: `appointment_status_logs.triggered_by` and
     * `appointment_history.changed_by` are uuid columns, and the old default
     * (the literal `'system:payment'`) made Postgres reject the whole transaction
     * with "invalid input syntax for type uuid" — so on a real database a PAID
     * booking was never confirmed and its payment_status never moved. The mocked
     * unit tests could not see it. The history note ("Confirmed by verified
     * payment") carries the attribution instead.
     */
    triggeredBy: string | null = null,
  ): Promise<'applied' | 'booking_closed'> {
    let bookingClosed = false;
    const confirmed = await this.dataSource.transaction(async (manager) => {
      const appointment = await this.support.loadForWrite(
        manager,
        tenantId,
        appointmentId,
      );

      // D-2: a CANCELLED booking is never revived or marked paid by a late
      // payment. The money did move (the Payment row says so), so the caller
      // raises a reconciliation exception for a person to decide — it is not
      // silently "paid and valid".
      if (
        outcome === 'paid' &&
        appointment.status === AppointmentStatus.CANCELLED
      ) {
        bookingClosed = true;
        return false;
      }

      const targetPayment =
        outcome === 'paid'
          ? AppointmentPaymentStatus.PAID
          : outcome === 'refunded'
            ? AppointmentPaymentStatus.REFUNDED
            : AppointmentPaymentStatus.PARTIALLY_REFUNDED;

      const paymentChanged = appointment.payment_status !== targetPayment;
      const shouldConfirm =
        outcome === 'paid' &&
        appointment.status === AppointmentStatus.PENDING_PAYMENT;

      if (!paymentChanged && !shouldConfirm) return false;

      appointment.payment_status = targetPayment;
      const previous = appointment.status;
      if (shouldConfirm) appointment.status = AppointmentStatus.CONFIRMED;
      await manager.getRepository(Appointment).save(appointment);

      if (shouldConfirm) {
        await this.support.writeStatusLog(
          manager,
          tenantId,
          appointment,
          AppointmentStatus.CONFIRMED,
          triggeredBy,
        );
        await this.support.writeHistory(
          manager,
          tenantId,
          appointment,
          previous,
          AppointmentStatus.CONFIRMED,
          triggeredBy,
          'Confirmed by verified payment',
        );
      }
      return shouldConfirm;
    });

    if (confirmed) {
      const updated = await this.reads.findOne(tenantId, appointmentId);
      this.support.emitStatusEvent(
        tenantId,
        updated,
        AppointmentStatus.CONFIRMED,
      );
    }
    return bookingClosed ? 'booking_closed' : 'applied';
  }

  // ───────────────── Unpaid booking expiry (decision D-2) ───────────────── //

  /**
   * Cancels bookings that were never paid. A PENDING_PAYMENT booking holds a slot
   * that nobody else can take, so it is released `ttlMinutes` after it was made
   * (15 by default; 0 switches this off). A booking is left alone while:
   *  - any money for it was captured (it is, or is about to be, CONFIRMED); or
   *  - a payment attempt for it is still in flight (opened in the last 30
   *    minutes — a payer mid-checkout is not cut off).
   * Each cancellation re-checks all of that under the booking's row lock, so a
   * payment confirming at the same instant either wins (booking stays) or loses
   * cleanly (the late payment is then flagged by the outcome consumer).
   * No refund is ever issued here.
   */
  async expireUnpaidBookings(
    ttlMinutes: number,
    limit = 200,
  ): Promise<{ scanned: number; expired: number; skipped: number }> {
    const result = { scanned: 0, expired: 0, skipped: 0 };
    if (!(ttlMinutes > 0)) return result;

    const rows: { id: string; tenant_id: string }[] =
      await this.dataSource.query(
        `SELECT a.id, a."tenantId" AS tenant_id
           FROM appointments a
          WHERE a.status = 'PENDING_PAYMENT'
            AND a.deleted_at IS NULL
            AND a.created_at <= now() - ($1::int * interval '1 minute')
            AND NOT EXISTS (
              SELECT 1 FROM payments p
               WHERE p."appointmentId" = a.id
                 AND (p.status IN (${CAPTURED_PAYMENT_STATUSES_SQL})
                      OR (p.status = 'PENDING' AND p.created_at > now() - interval '${inFlightPaymentWindowMinutes()} minutes'))
            )
          ORDER BY a.created_at ASC
          LIMIT $2`,
        [Math.floor(ttlMinutes), limit],
      );
    result.scanned = rows.length;

    for (const row of rows) {
      try {
        if (await this.expireUnpaid(row.tenant_id, row.id, ttlMinutes)) {
          result.expired += 1;
        } else {
          result.skipped += 1;
        }
      } catch (err) {
        result.skipped += 1;
        this.logger.warn(
          `expireUnpaidBookings: ${row.id} failed: ${(err as Error).message}`,
        );
      }
    }
    return result;
  }

  private async expireUnpaid(
    tenantId: string,
    id: string,
    ttlMinutes: number,
  ): Promise<boolean> {
    const reason = `Not paid within ${ttlMinutes} minutes`;
    let expired = false;
    let bookedAt: Date | undefined;
    await this.dataSource.transaction(async (manager) => {
      const appointment = await this.support.loadForWrite(
        manager,
        tenantId,
        id,
      );
      if (
        appointment.status !== AppointmentStatus.PENDING_PAYMENT ||
        appointment.payment_status === AppointmentPaymentStatus.PAID
      ) {
        return;
      }
      bookedAt = appointment.created_at;
      const captured: unknown[] = await manager.query(
        `SELECT 1 FROM payments
          WHERE "appointmentId" = $1
            AND (status IN (${CAPTURED_PAYMENT_STATUSES_SQL})
                 OR (status = 'PENDING' AND created_at > now() - interval '${inFlightPaymentWindowMinutes()} minutes'))
          LIMIT 1`,
        [id],
      );
      if (captured.length > 0) return;

      const previous = appointment.status;
      appointment.status = AppointmentStatus.CANCELLED;
      await manager.getRepository(Appointment).save(appointment);
      await this.support.writeStatusLog(
        manager,
        tenantId,
        appointment,
        AppointmentStatus.CANCELLED,
        null,
      );
      await this.support.writeHistory(
        manager,
        tenantId,
        appointment,
        previous,
        AppointmentStatus.CANCELLED,
        null,
        `Cancelled: ${reason}`,
      );
      expired = true;
    });

    if (expired) {
      await this.support.releaseBookingUnit(tenantId, bookedAt);
      const cancelled = await this.reads.findOne(tenantId, id);
      this.emitter.emit(
        AppointmentCancelledEvent.eventName,
        new AppointmentCancelledEvent(
          tenantId,
          cancelled.id,
          cancelled.customer!.id,
          reason,
        ),
      );
    }
    return expired;
  }

  /**
   * Soft-delete an appointment. Only permitted for already-closed records
   * (CANCELLED / NO_SHOW) — active or completed appointments are preserved for
   * reporting and must be cancelled first.
   */
  async remove(tenantId: string, userId: string, id: string): Promise<void> {
    // SEC-02 — tenant AND branch scoped (404 for a sibling branch's record).
    await this.dataSource.transaction(async (manager) => {
      const appointment = await this.support.loadForWrite(
        manager,
        tenantId,
        id,
      );

      if (
        appointment.status !== AppointmentStatus.CANCELLED &&
        appointment.status !== AppointmentStatus.NO_SHOW
      ) {
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'Only cancelled or no-show appointments can be deleted. Cancel it first.',
        });
      }

      await manager.getRepository(Appointment).softRemove(appointment);
    });
  }

  // ════════════════════════════ Private helpers ══════════════════════════════ //
}
