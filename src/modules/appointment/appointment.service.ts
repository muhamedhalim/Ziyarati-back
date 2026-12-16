import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentHistory } from '../../entities/Calendar&Appointments/AppointmentHistory';
import { AppointmentStatusLog } from '../../entities/Calendar&Appointments/AppointmentStatusLog';
import { AppointmentNote } from '../../entities/Calendar&Appointments/AppointmentNote';
import { AppointmentReschedule } from '../../entities/Calendar&Appointments/AppointmentReschedule';
import { AppointmentCancellation } from '../../entities/Calendar&Appointments/AppointmentCancellation';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { AvailabilityService } from '../scheduling/availability.service';
import { UsageService } from '../subscription-billing/usage.service';
import { SubscriptionService } from '../subscription-billing/subscription.service';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { StaffScopeService } from '../../core/staff-scope/staff-scope.service';
import { OnlinePaymentCapabilityService } from '../payments/online-payment-capability.service';
import { AppointmentAuditService } from './appointment-audit.service';
import { AppointmentWriteSupport } from './appointment-write-support';
import { AppointmentReads } from './appointment-reads';
import { AppointmentBooking } from './appointment-booking';
import { AppointmentLifecycle } from './appointment-lifecycle';
export type {
  AppointmentCaller,
  TimelineEntry,
  ReminderView,
} from './appointment.shared';

/**
 * Appointment domain service.
 *
 * ─── TENANT ISOLATION (enforced in EVERY method) ───────────────────────────
 * `tenantId` is always supplied by the controller from the authenticated
 * principal (TenantContext) — NEVER from the request body/URL. It is applied:
 *   • on reads  → `where: { tenant: { id: tenantId } }` (and joined in QB);
 *   • on writes → every row is stamped `tenant: { id: tenantId }`;
 *   • on cross-references → branch/customer/staff/services are re-loaded with a
 *     tenant filter, so an attacker cannot attach another clinic's resources.
 * A row that belongs to another tenant simply "does not exist" (404), so there
 * is no information leak across tenants.
 */
@Injectable()
export class AppointmentsService {
  private readonly logger = new Logger('AppointmentsService');

  private readonly support: AppointmentWriteSupport;
  private readonly reads: AppointmentReads;
  private readonly booking: AppointmentBooking;
  private readonly lifecycle: AppointmentLifecycle;

  constructor(
    @InjectRepository(Appointment)
    private readonly appointments: Repository<Appointment>,
    @InjectRepository(AppointmentNote)
    private readonly notes: Repository<AppointmentNote>,
    @InjectRepository(AppointmentHistory)
    private readonly history: Repository<AppointmentHistory>,
    @InjectRepository(AppointmentStatusLog)
    private readonly statusLogs: Repository<AppointmentStatusLog>,
    @InjectRepository(AppointmentReschedule)
    private readonly reschedules: Repository<AppointmentReschedule>,
    @InjectRepository(AppointmentCancellation)
    private readonly cancellations: Repository<AppointmentCancellation>,
    @InjectRepository(ScheduledNotification)
    private readonly scheduledNotifications: Repository<ScheduledNotification>,
    private readonly dataSource: DataSource,
    /** The single availability engine: every booking path validates through it. */
    private readonly availability: AvailabilityService,
    private readonly usage: UsageService,
    private readonly emitter: EventEmitter2,
    private readonly subscriptions: SubscriptionService,
    /** Clinic-wide activity trail. Every call is best-effort and happens
     *  AFTER the owning transaction commits — see `recordAudit`. */
    private readonly audit: AppointmentAuditService,
    /** The one authority on "which branches may this caller touch". */
    private readonly branchScope: BranchScopeService,
    /** The one authority on "which StaffProfile, if any, IS this caller". */
    private readonly staffScope: StaffScopeService,
    /** Can this clinic actually collect an online payment right now? Decides
     *  PENDING_PAYMENT vs CONFIRMED at booking (see `isOnlinePaymentDue`). */
    private readonly onlinePayments: OnlinePaymentCapabilityService,
  ) {
    // Audit P-03: the work lives in these units; this class is the façade
    // (constructor and public API unchanged).
    this.support = new AppointmentWriteSupport(
      this.dataSource,
      this.usage,
      this.emitter,
      this.audit,
      this.branchScope,
      this.onlinePayments,
      this.logger,
    );
    this.reads = new AppointmentReads(
      this.appointments,
      this.notes,
      this.history,
      this.statusLogs,
      this.reschedules,
      this.cancellations,
      this.scheduledNotifications,
      this.dataSource,
      this.branchScope,
      this.staffScope,
    );
    this.booking = new AppointmentBooking(
      this.dataSource,
      this.availability,
      this.usage,
      this.emitter,
      this.subscriptions,
      this.support,
      this.reads,
    );
    this.lifecycle = new AppointmentLifecycle(
      this.dataSource,
      this.availability,
      this.emitter,
      this.staffScope,
      this.logger,
      this.support,
      this.reads,
    );
  }

  /** See {@link AppointmentReads.findAll}. */
  findAll(
    ...args: Parameters<AppointmentReads['findAll']>
  ): ReturnType<AppointmentReads['findAll']> {
    return this.reads.findAll(...args);
  }

  /** See {@link AppointmentReads.findOne}. */
  findOne(
    ...args: Parameters<AppointmentReads['findOne']>
  ): ReturnType<AppointmentReads['findOne']> {
    return this.reads.findOne(...args);
  }

  /** See {@link AppointmentReads.withStaffNames}. */
  withStaffNames<T extends { staff?: StaffProfile | null }>(
    tenantId: string,
    rows: T[],
  ): Promise<T[]> {
    return this.reads.withStaffNames(tenantId, rows);
  }

  /** See {@link AppointmentBooking.create}. */
  create(
    ...args: Parameters<AppointmentBooking['create']>
  ): ReturnType<AppointmentBooking['create']> {
    return this.booking.create(...args);
  }

  /** See {@link AppointmentBooking.update}. */
  update(
    ...args: Parameters<AppointmentBooking['update']>
  ): ReturnType<AppointmentBooking['update']> {
    return this.booking.update(...args);
  }

  /** See {@link AppointmentBooking.setServices}. */
  setServices(
    ...args: Parameters<AppointmentBooking['setServices']>
  ): ReturnType<AppointmentBooking['setServices']> {
    return this.booking.setServices(...args);
  }

  /** See {@link AppointmentLifecycle.changeStatus}. */
  changeStatus(
    ...args: Parameters<AppointmentLifecycle['changeStatus']>
  ): ReturnType<AppointmentLifecycle['changeStatus']> {
    return this.lifecycle.changeStatus(...args);
  }

  /** See {@link AppointmentLifecycle.applyStatusChangeInTx}. */
  applyStatusChangeInTx(
    ...args: Parameters<AppointmentLifecycle['applyStatusChangeInTx']>
  ): ReturnType<AppointmentLifecycle['applyStatusChangeInTx']> {
    return this.lifecycle.applyStatusChangeInTx(...args);
  }

  /** See {@link AppointmentLifecycle.afterStatusChange}. */
  afterStatusChange(
    ...args: Parameters<AppointmentLifecycle['afterStatusChange']>
  ): ReturnType<AppointmentLifecycle['afterStatusChange']> {
    return this.lifecycle.afterStatusChange(...args);
  }

  /** See {@link AppointmentLifecycle.setFollowUp}. */
  setFollowUp(
    ...args: Parameters<AppointmentLifecycle['setFollowUp']>
  ): ReturnType<AppointmentLifecycle['setFollowUp']> {
    return this.lifecycle.setFollowUp(...args);
  }

  /** See {@link AppointmentLifecycle.cancel}. */
  cancel(
    ...args: Parameters<AppointmentLifecycle['cancel']>
  ): ReturnType<AppointmentLifecycle['cancel']> {
    return this.lifecycle.cancel(...args);
  }

  /** See {@link AppointmentLifecycle.reschedule}. */
  reschedule(
    ...args: Parameters<AppointmentLifecycle['reschedule']>
  ): ReturnType<AppointmentLifecycle['reschedule']> {
    return this.lifecycle.reschedule(...args);
  }

  /** See {@link AppointmentLifecycle.addNote}. */
  addNote(
    ...args: Parameters<AppointmentLifecycle['addNote']>
  ): ReturnType<AppointmentLifecycle['addNote']> {
    return this.lifecycle.addNote(...args);
  }

  /** See {@link AppointmentReads.listNotes}. */
  listNotes(
    ...args: Parameters<AppointmentReads['listNotes']>
  ): ReturnType<AppointmentReads['listNotes']> {
    return this.reads.listNotes(...args);
  }

  /** See {@link AppointmentReads.getTimeline}. */
  getTimeline(
    ...args: Parameters<AppointmentReads['getTimeline']>
  ): ReturnType<AppointmentReads['getTimeline']> {
    return this.reads.getTimeline(...args);
  }

  /** See {@link AppointmentReads.listReminders}. */
  listReminders(
    ...args: Parameters<AppointmentReads['listReminders']>
  ): ReturnType<AppointmentReads['listReminders']> {
    return this.reads.listReminders(...args);
  }

  /** See {@link AppointmentLifecycle.applyPaymentOutcome}. */
  applyPaymentOutcome(
    ...args: Parameters<AppointmentLifecycle['applyPaymentOutcome']>
  ): ReturnType<AppointmentLifecycle['applyPaymentOutcome']> {
    return this.lifecycle.applyPaymentOutcome(...args);
  }

  /** See {@link AppointmentLifecycle.expireUnpaidBookings}. */
  expireUnpaidBookings(
    ...args: Parameters<AppointmentLifecycle['expireUnpaidBookings']>
  ): ReturnType<AppointmentLifecycle['expireUnpaidBookings']> {
    return this.lifecycle.expireUnpaidBookings(...args);
  }

  /** See {@link AppointmentLifecycle.remove}. */
  remove(
    ...args: Parameters<AppointmentLifecycle['remove']>
  ): ReturnType<AppointmentLifecycle['remove']> {
    return this.lifecycle.remove(...args);
  }
}
