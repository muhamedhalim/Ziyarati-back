import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { OutboxJob } from '../../entities/Campaigns/OutboxJob';
import {
  readBookingSettings,
  type BookingTenantSettings,
} from './appointment-tenant-settings';
import { QUEUE, JOB } from '../../queue/queue.constants';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { Customer } from '../../entities/CRM/Customer';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { User } from '../../entities/Auth&RBAC/User';
import {
  AppointmentSource,
  AppointmentStatus,
  AppointmentPaymentStatus,
} from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { AvailabilityService } from '../scheduling/availability.service';
import { parseInstantInZone } from '../scheduling/timezone.util';
import { UsageService } from '../subscription-billing/usage.service';
import { USAGE_METRIC } from '../entitlements/usage-metric';
import { SubscriptionService } from '../subscription-billing/subscription.service';
import { assertProviderCompatible } from '../staff/provider-eligibility';
import { CreateAppointmentDto } from './dto/create-appointment.dto';
import { UpdateAppointmentDto } from './dto/update-appointment.dto';
import { SetAppointmentServicesDto } from './dto/set-appointment-services.dto';
import { APPOINTMENT_AUDIT_ACTION } from './appointment-audit.service';
import {
  AppointmentCreatedEvent,
  AppointmentUpdatedEvent,
} from '../../events/appointment.events';
import { AppointmentWriteSupport } from './appointment-write-support';
import { AppointmentReads } from './appointment-reads';

/**
 * Booking writes: create an appointment, edit it, and replace its services.
 *
 * Part of `AppointmentsService`, moved out verbatim (audit P-03): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AppointmentBooking {
  constructor(
    private readonly dataSource: DataSource,
    private readonly availability: AvailabilityService,
    private readonly usage: UsageService,
    private readonly emitter: EventEmitter2,
    private readonly subscriptions: SubscriptionService,
    private readonly support: AppointmentWriteSupport,
    private readonly reads: AppointmentReads,
  ) {}

  async create(
    tenantId: string,
    userId: string,
    dto: CreateAppointmentDto,
    options: { requireBookableStaff?: boolean } = {},
  ): Promise<Appointment> {
    // FND-031: also enforced at the route level (SubscriptionAccessGuard, for
    // the HTTP path) — repeated here so a QUEUED/worker-triggered call into
    // this same seam is covered too (background paths never go through a guard).
    await this.subscriptions.assertBillableActionAllowed(tenantId);

    const reads = this.dataSource.manager;

    // All references validated within the same tenant scope AND against the
    // selected BRANCH — a service or doctor belonging to the clinic is not
    // enough, it has to be offered/working at the branch being booked.
    // Both AI channels are additionally strict (see assertStaffAtBranch): they
    // may only book what the shared availability engine OFFERS, and it offers
    // nothing for a doctor without a schedule at this branch. The WhatsApp bot
    // used to book under the permissive staff rules, so a time the model made
    // up (a no-schedule doctor at 03:00 inside branch hours) was accepted there
    // while the website bot refused the identical request.
    const aiChannel =
      dto.source === AppointmentSource.PUBLIC_AI ||
      dto.source === AppointmentSource.WHATSAPP_BOT;
    const strictBranchScope = aiChannel;
    // Also yields the branch `timezone` snapshotted onto the booking below, so
    // the booked local wall-time stays stable if the branch is later moved to
    // another timezone.
    const branch = await this.support.assertBranch(
      reads,
      tenantId,
      dto.branchId,
    );
    await this.support.assertCustomer(reads, tenantId, dto.customerId);
    const staff = await this.support.assertStaffAtBranch(
      reads,
      tenantId,
      dto.branchId,
      dto.staffId,
      strictBranchScope,
    );
    // Opt-in: only the dashboard's own POST /appointments asks for this. The
    // assistant / waitlist / integration-import callers choose their staff
    // from their own rosters and keep their existing behaviour.
    if (options.requireBookableStaff) {
      await this.support.assertStaffBookableForAppointments(
        reads,
        tenantId,
        staff,
      );
    }
    const services = await this.support.loadServices(
      reads,
      tenantId,
      dto.branchId,
      dto.serviceIds,
    );
    if (dto.mainCategoryId) {
      await this.support.assertServicesInMainCategory(
        reads,
        tenantId,
        dto.mainCategoryId,
        services.map((s) => s.service.id),
      );
    }
    // Every caller, not only the dashboard: a medical provider is booked only
    // for services their classifications (and assigned services) cover.
    if (staff.is_medical_provider) {
      await assertProviderCompatible(
        reads,
        tenantId,
        staff.id,
        services.map((s) => s.service.id),
      );
    }

    // A zone-less `startAt` ("2026-12-01T10:00") is the BRANCH's wall clock, not
    // the server's UTC; an input with `Z` / an offset is absolute and unchanged.
    const startAt = parseInstantInZone(dto.startAt, branch.timezone);
    const { endAt, totalAmount } = this.support.computeWindowAndTotal(
      startAt,
      services,
      dto.endAt
        ? parseInstantInZone(dto.endAt, branch.timezone).toISOString()
        : undefined,
    );
    // PD-6 (AI-027): the assistant's own booking sources reject a past
    // startAt; every other source (MANUAL, PLATFORM) is unaffected.
    const isAssistantSource =
      dto.source === AppointmentSource.WHATSAPP_BOT ||
      dto.source === AppointmentSource.PUBLIC_AI;
    this.support.assertChronological(startAt, endAt, isAssistantSource);

    // Single source of truth — validate REAL availability (working hours,
    // calendar slots, blocked periods, holidays, staff time off / active flag,
    // and existing appointment conflicts). No `manager`: see the note above —
    // passing one bought no isolation and cost the pool deadlock.
    //
    // P2 (Phase 6): `branch`/`staff` above already validated these exact
    // tenant-owned rows — passing them through skips AvailabilityService's
    // own redundant re-fetch of the identical rows (measured: 4 duplicate
    // statements per booking before this change).
    await this.availability.assertBookable(
      tenantId,
      dto.branchId,
      dto.staffId,
      startAt,
      endAt,
      {
        preloadedBranch: branch,
        preloadedStaff: staff,
        // GAP-05: an AI channel may only book what it was offered — same rule
        // for the website and the WhatsApp assistant.
        requirePositiveAvailability: aiChannel,
      },
    );

    // Insured patients are never charged online — see AppointmentPaymentStatus.INSURANCE.
    const paymentStatus = dto.hasInsurance
      ? AppointmentPaymentStatus.INSURANCE
      : AppointmentPaymentStatus.UNPAID;

    // M-9: `status` used to be PENDING_PAYMENT unconditionally, while the only
    // automatic route to CONFIRMED is a VERIFIED payment event
    // (`applyPaymentOutcome`). So a booking with nothing to pay — insured,
    // zero total, or a clinic that doesn't collect online — waited forever for
    // a payment that could never arrive, and a staff member had to advance it
    // by hand. Now the two axes agree: if no online payment is due, the
    // booking is confirmed at creation. Insurance still never implies PAID;
    // `payment_status` stays INSURANCE.
    // One `tenant_settings` statement serves both the payment decision and the booking's currency.
    let settingsRead: Promise<BookingTenantSettings> | undefined;
    const bookingSettings = () =>
      (settingsRead ??= readBookingSettings(reads, tenantId));
    const paymentDue = await this.support.isOnlinePaymentDue(
      reads,
      bookingSettings,
      tenantId,
      dto.hasInsurance === true,
      totalAmount,
    );
    const status = paymentDue
      ? AppointmentStatus.PENDING_PAYMENT
      : AppointmentStatus.CONFIRMED;

    // Validated BEFORE the write transaction opens, so a malformed clinic
    // currency is refused without ever taking a usage reservation.
    const bookingCurrency = await this.support.resolveBookingCurrency(
      dto.currency,
      tenantId,
      bookingSettings,
    );

    // ── Phase 2: the write — quota admission + the four INSERTs, nothing else ─
    // Atomicity is unchanged: the usage increment and every row this booking
    // creates still commit or roll back together, and a 23P01 from the
    // exclusion constraint still undoes the increment.
    const created = await this.support.windowWriteTransaction(
      async (manager) => {
        // FND-034: quota check-and-increment, atomic, INSIDE this transaction —
        // a rollback (any failure below, or a concurrent double-booking loss)
        // undoes the increment too; a second concurrent request blocks on the
        // usage row's lock until this one commits. Placed after every other
        // validation so only a genuine quota exhaustion reaches this point.
        const admission = await this.usage.incrementIfWithinLimit(
          tenantId,
          USAGE_METRIC.APPOINTMENTS,
          1,
          manager,
        );
        if (!admission.applied) {
          throw new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED, {
            message: `Usage limit reached for ${USAGE_METRIC.APPOINTMENTS} (${admission.used}/${admission.limit})`,
            publicContext: {
              metric: USAGE_METRIC.APPOINTMENTS,
              used: admission.used,
              limit: admission.limit,
              requested: 1,
            },
          });
        }

        const repo = manager.getRepository(Appointment);

        const appointment = repo.create({
          tenant: { id: tenantId } as Tenant,
          branch: { id: dto.branchId } as Branch,
          customer: { id: dto.customerId } as Customer,
          staff: { id: dto.staffId } as StaffProfile,
          start_at: startAt,
          end_at: endAt,
          status,
          payment_status: paymentStatus,
          total_amount: totalAmount,
          // Spec 018 (T6, FR-004b): the booking currency is ALWAYS the clinic's —
          // a client can no longer pick it. `dto.currency` is deprecated: it is
          // accepted and ignored, and a mismatching value is logged for one release.
          currency: bookingCurrency,
          booked_timezone: branch.timezone,
          notes: dto.notes,
          source: dto.source ?? AppointmentSource.MANUAL,
          booked_by: { id: userId } as User,
        });
        const saved = await repo.save(appointment);

        await this.support.persistServices(manager, tenantId, saved, services);
        await this.support.writeStatusLog(
          manager,
          tenantId,
          saved,
          status,
          userId,
        );
        await this.support.writeHistory(
          manager,
          tenantId,
          saved,
          undefined,
          status,
          userId,
          'Appointment created',
        );

        // P1.5 (MS-007) — reminder scheduling as a transactional outbox row,
        // on the SAME `manager` this whole transaction already holds, not a
        // new connection. Closes the exact loss the load test measured:
        // `ReminderListener.onCreated` (still handles CONFIRMED/CANCELLED/
        // COMPLETED/NO_SHOW/RESCHEDULED, untouched) needed 3-4 fresh DB reads
        // AFTER this transaction committed, competing for a pool connection
        // against live request traffic — under saturation it lost that race
        // and the reminder was silently never scheduled, with the booking
        // itself already returned 201. Writing this row costs one INSERT on
        // a connection already held; it commits or rolls back with the
        // booking, and `NotificationsProcessor` (worker, its own separate
        // pool, BullMQ retries + DLQ on exhaustion) does the actual
        // `ReminderSchedulerService.scheduleFor` work — the same idempotent
        // method the listener already called, so nothing about HOW reminders
        // get scheduled changes, only WHEN the read work happens and what
        // guarantees it if that read work fails the first time.
        await manager.save(
          manager.create(OutboxJob, {
            queue: QUEUE.NOTIFICATIONS,
            job_name: JOB.REMINDERS_SCHEDULE,
            dedupe_key: `reminders-schedule-${saved.id}`,
            payload: { tenantId, appointmentId: saved.id },
          }),
        );

        return saved;
      },
    );

    const appointment = await this.reads.findOne(tenantId, created.id);

    // Activity trail — AFTER the transaction has committed, so an audit
    // failure can never turn a successful booking into a failed one.
    // PUBLIC_AI is excluded: the public-booking and waitlist-acceptance flows
    // that use it already record their own dedicated action, and logging both
    // would show one real-world booking as two entries.
    if (appointment.source !== AppointmentSource.PUBLIC_AI) {
      await this.support.recordAudit(
        APPOINTMENT_AUDIT_ACTION.CREATED,
        tenantId,
        appointment,
        userId,
        { after: { source: appointment.source } },
      );
    }

    this.emitter.emit(
      AppointmentCreatedEvent.eventName,
      new AppointmentCreatedEvent(
        tenantId,
        appointment.id,
        appointment.customer!.id,
        appointment.staff!.id,
        appointment.branch!.id,
        appointment.start_at,
        appointment.status,
      ),
    );
    return appointment;
  }

  // ───────────────────────────── Update ──────────────────────────────────── //

  /** Reassign staff/branch and edit notes. Date/time → reschedule; services → setServices. */
  async update(
    tenantId: string,
    userId: string,
    id: string,
    dto: UpdateAppointmentDto,
    /** The service set the caller is about to apply via `setServices`, if any. */
    options: { nextServiceIds?: string[] } = {},
  ): Promise<Appointment> {
    let emittedChanges: string[] = [];
    let madeChanges = false;
    await this.support.windowWriteTransaction(async (manager) => {
      const appointment = await this.support.loadForWrite(
        manager,
        tenantId,
        id,
      );
      this.support.assertNotTerminal(appointment, 'updated');

      const changes: string[] = [];
      let availabilityAffected = false;

      if (dto.branchId && dto.branchId !== appointment.branch?.id) {
        await this.support.assertBranch(manager, tenantId, dto.branchId);
        appointment.branch = { id: dto.branchId } as Branch;
        changes.push('branch reassigned');
        availabilityAffected = true;
      }

      if (dto.staffId && dto.staffId !== appointment.staff?.id) {
        // Validate against the branch the appointment will END UP at — a branch
        // reassignment in the same call has already been applied above, so
        // moving both at once is checked as the pair it actually is.
        const next = await this.support.assertStaffAtBranch(
          manager,
          tenantId,
          appointment.branch!.id,
          dto.staffId,
          appointment.source === AppointmentSource.PUBLIC_AI,
        );
        await this.support.assertStaffBookableForAppointments(
          manager,
          tenantId,
          next,
        );
        if (next.is_medical_provider) {
          await assertProviderCompatible(
            manager,
            tenantId,
            next.id,
            options.nextServiceIds ??
              (await this.support.bookedServiceIds(manager, appointment.id)),
          );
        }
        appointment.staff = { id: dto.staffId } as StaffProfile;
        changes.push('staff reassigned');
        availabilityAffected = true;
      } else if (
        dto.branchId &&
        dto.branchId !== undefined &&
        availabilityAffected
      ) {
        // Branch moved but staff did not: the EXISTING doctor must work at the
        // new branch, otherwise the move silently creates the exact
        // cross-branch booking this check exists to prevent.
        await this.support.assertStaffAtBranch(
          manager,
          tenantId,
          appointment.branch!.id,
          appointment.staff!.id,
          appointment.source === AppointmentSource.PUBLIC_AI,
        );
      }

      // Reassigning the branch or staff changes the availability context, so the
      // (new branch, new staff, current window) must be re-validated through the
      // single engine — not just the previous staff-overlap check.
      if (availabilityAffected) {
        await this.availability.assertBookable(
          tenantId,
          appointment.branch.id,
          appointment.staff.id,
          appointment.start_at,
          appointment.end_at,
          { excludeAppointmentId: appointment.id, manager },
        );
      }

      if (dto.notes !== undefined) {
        appointment.notes = dto.notes;
        changes.push('notes updated');
      }

      if (changes.length > 0) {
        await manager.getRepository(Appointment).save(appointment);
      }

      if (changes.length) {
        madeChanges = true;
        await this.support.writeHistory(
          manager,
          tenantId,
          appointment,
          appointment.status,
          appointment.status,
          userId,
          changes.join('; '),
        );
        emittedChanges = [...changes];
      }
    });

    const appointment = await this.reads.findOne(tenantId, id);
    if (madeChanges) {
      // `changes` are already the human-readable field summaries this method
      // built for its own history row — reusing them means the Activity log's
      // "what changed" answer never drifts from the appointment timeline's.
      await this.support.recordAudit(
        APPOINTMENT_AUDIT_ACTION.UPDATED,
        tenantId,
        appointment,
        userId,
        { after: { changes: emittedChanges } },
      );
      this.emitter.emit(
        AppointmentUpdatedEvent.eventName,
        new AppointmentUpdatedEvent(
          tenantId,
          appointment.id,
          appointment.customer!.id,
          emittedChanges.join('; '),
        ),
      );
    }
    return appointment;
  }

  /** Replace the appointment's services and recompute duration + total. */
  async setServices(
    tenantId: string,
    userId: string,
    id: string,
    dto: SetAppointmentServicesDto,
  ): Promise<Appointment> {
    await this.support.windowWriteTransaction(async (manager) => {
      const appointment = await this.support.loadForWrite(
        manager,
        tenantId,
        id,
      );
      this.support.assertNotTerminal(appointment, 'modified');
      await this.support.assertNotPaid(manager, tenantId, appointment.id);

      // Priced at the appointment's OWN branch, so replacing the service set
      // never silently re-prices it off the clinic-wide `base_price`.
      const services = await this.support.loadServices(
        manager,
        tenantId,
        appointment.branch!.id,
        dto.serviceIds,
        // D5 refuses NEW services of a switched-off category; one already on
        // this appointment may stay, so re-saving it never fails.
        new Set(await this.support.bookedServiceIds(manager, appointment.id)),
      );
      await assertProviderCompatible(
        manager,
        tenantId,
        appointment.staff!.id,
        services.map((s) => s.service.id),
      );

      // Replace set: clear existing rows for THIS appointment, then re-add.
      await manager.getRepository(AppointmentServiceEntity).delete({
        appointment: { id: appointment.id },
      });

      const { endAt, totalAmount } = this.support.computeWindowAndTotal(
        appointment.start_at,
        services,
      );
      this.support.assertChronological(appointment.start_at, endAt);

      // Replacing the service set CHANGES THE WINDOW — a longer service pushes
      // `end_at` out, which can run the appointment into the doctor's next
      // booking, past the end of their shift, or into a blocked period. This
      // was the one write path that moved an appointment's window without
      // re-validating it: overlaps were caught only by the database's exclusion
      // constraint (with a generic message), and working-hours / blocked /
      // holiday violations were not caught at all.
      //
      // Only re-checked when the window actually moved, so a pure re-pricing
      // (same total duration) stays a cheap write.
      if (endAt.getTime() !== appointment.end_at.getTime()) {
        await this.availability.assertBookable(
          tenantId,
          appointment.branch!.id,
          appointment.staff!.id,
          appointment.start_at,
          endAt,
          { excludeAppointmentId: appointment.id, manager },
        );
      }

      appointment.end_at = endAt;
      appointment.total_amount = totalAmount;
      await manager.getRepository(Appointment).save(appointment);

      await this.support.persistServices(
        manager,
        tenantId,
        appointment,
        services,
      );
      await this.support.writeHistory(
        manager,
        tenantId,
        appointment,
        appointment.status,
        appointment.status,
        userId,
        `Services updated (${services.length} service(s))`,
      );
    });

    return this.reads.findOne(tenantId, id);
  }

  // ─────────────────────────── Status lifecycle ──────────────────────────── //
}
