import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import {
  And,
  DataSource,
  EntityManager,
  FindOptionsWhere,
  In,
  LessThan,
  MoreThanOrEqual,
  Raw,
  Repository,
} from 'typeorm';

import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { AppointmentHistory } from '../../entities/Calendar&Appointments/AppointmentHistory';
import { AppointmentStatusLog } from '../../entities/Calendar&Appointments/AppointmentStatusLog';
import { AppointmentNote } from '../../entities/Calendar&Appointments/AppointmentNote';
import { AppointmentReschedule } from '../../entities/Calendar&Appointments/AppointmentReschedule';
import { AppointmentCancellation } from '../../entities/Calendar&Appointments/AppointmentCancellation';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { OutboxJob } from '../../entities/Campaigns/OutboxJob';
import {
  listAppointmentReminders,
  type ReminderView,
} from '../notifications/appointment-reminder-view';
import {
  readBookingSettings,
  type BookingTenantSettings,
} from './appointment-tenant-settings';
import { QUEUE, JOB } from '../../queue/queue.constants';
import { AppointmentActionOrigin } from '../../entities/enums';

import { Branch } from '../../entities/SaaS-Core/Branch';
import { Customer } from '../../entities/CRM/Customer';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { StaffSchedule } from '../../entities/Staff/StaffSchedule';
import { Service, PricingType } from '../../entities/Services/Service';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { User } from '../../entities/Auth&RBAC/User';

import {
  AppointmentSource,
  AppointmentStatus,
  AppointmentPaymentStatus,
} from '../../entities/enums';
import { AppError, ErrorCode, isDeadlockDetected } from '../../common/errors';
import { assertFollowUpDate } from './follow-up-date.util';
import { AvailabilityService } from '../scheduling/availability.service';
import {
  PLATFORM_TIME_ZONE,
  isZonelessIso,
  parseInstantInZone,
  resolveZone,
} from '../scheduling/timezone.util';
import { UsageService } from '../subscription-billing/usage.service';
import {
  currentPeriodMonth,
  USAGE_METRIC,
} from '../subscription-billing/usage-metric';
import { SubscriptionService } from '../subscription-billing/subscription.service';
import {
  OWN_STAFF_SETTABLE_APPOINTMENT_STATUSES,
  isScopedToOwnStaff,
} from '../../rbac/rbac.constants';
import { UserRole } from '../../entities/Auth&RBAC/UserRole';
import {
  assertProviderCompatible,
  isEligibleProvider,
} from '../staff/provider-eligibility';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { StaffScopeService } from '../../core/staff-scope/staff-scope.service';
import { OnlinePaymentCapabilityService } from '../payments/online-payment-capability.service';

/** Authenticated principal's identity + permission set — enough to apply ownership scoping. */
export interface AppointmentCaller {
  id: string;
  permissions: string[];
}

import { CreateAppointmentDto } from './dto/create-appointment.dto';
import { UpdateAppointmentDto } from './dto/update-appointment.dto';
import { QueryAppointmentsDto } from './dto/query-appointments.dto';
import { ChangeAppointmentStatusDto } from './dto/change-appointment-status.dto';
import { CancelAppointmentDto } from './dto/cancel-appointment.dto';
import { RescheduleAppointmentDto } from './dto/reschedule-appointment.dto';
import { AddAppointmentNoteDto } from './dto/add-appointment-note.dto';
import { SetAppointmentServicesDto } from './dto/set-appointment-services.dto';
import { resolveEffectivePrice, sumMoney } from '../services/service-pricing';
import { servicesInUnselectedCategories } from '../services/offerable-service.filter';
import { clinicTimezoneOrDefault } from '../tenant/tenant-locale.defaults';
import {
  loadBranchPriceRows,
  resolveBranchOffers,
} from '../services/branch-catalog';
import { normalizeCurrencyCode } from '../../common/utils/currency-code.util';
import { recordSaleForCompletedVisit } from '../consultation-sales/consultation-sales.service';
import { recordCompensationForCompletedVisit } from '../staff/compensation/compensation-earning';
import { closeLiveQueueEntry } from '../patient-queue/queue-entry-close';
import {
  AppointmentAuditService,
  APPOINTMENT_AUDIT_ACTION,
  type AppointmentAuditAction,
} from './appointment-audit.service';
import {
  AppointmentCancelledEvent,
  AppointmentCompletedEvent,
  AppointmentConfirmedEvent,
  AppointmentCreatedEvent,
  AppointmentInProgressEvent,
  AppointmentNoShowEvent,
  AppointmentRescheduledEvent,
  AppointmentUpdatedEvent,
} from '../../events/appointment.events';
import {
  CAPTURED_PAYMENT_STATUSES_SQL,
  COLLECTED_PAYMENT_STATUSES_SQL,
  inFlightPaymentWindowMinutes,
} from '../payments/payment-status-sql';

/** Terminal statuses — no further lifecycle transitions are permitted. */
const TERMINAL_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.COMPLETED,
  AppointmentStatus.CANCELLED,
  AppointmentStatus.NO_SHOW,
];

/**
 * Allowed status transitions (the appointment lifecycle state-machine).
 * `RESCHEDULED` is reachable only through the reschedule flow, not changeStatus.
 */
const ALLOWED_TRANSITIONS: Record<AppointmentStatus, AppointmentStatus[]> = {
  [AppointmentStatus.PENDING_PAYMENT]: [
    AppointmentStatus.CONFIRMED,
    AppointmentStatus.CANCELLED,
    AppointmentStatus.NO_SHOW,
  ],
  [AppointmentStatus.CONFIRMED]: [
    AppointmentStatus.IN_PROGRESS,
    AppointmentStatus.COMPLETED,
    AppointmentStatus.CANCELLED,
    AppointmentStatus.NO_SHOW,
  ],
  [AppointmentStatus.IN_PROGRESS]: [
    AppointmentStatus.COMPLETED,
    AppointmentStatus.CANCELLED,
  ],
  [AppointmentStatus.RESCHEDULED]: [
    AppointmentStatus.CONFIRMED,
    AppointmentStatus.CANCELLED,
    AppointmentStatus.NO_SHOW,
  ],
  [AppointmentStatus.COMPLETED]: [],
  [AppointmentStatus.CANCELLED]: [],
  [AppointmentStatus.NO_SHOW]: [],
};

/**
 * A service together with the price that applies AT the appointment's branch —
 * from `service_prices` when the clinic has configured one there, else the
 * service's own `base_price`. Carried through window/total computation and
 * snapshotted onto `appointment_services`, so the charged amount is always
 * server-derived.
 */
interface PricedService {
  service: Service;
  /** EFFECTIVE price at booking time (offer price while one is active). */
  price: number;
  /** ORIGINAL price (branch price, else base) — snapshotted beside `price`. */
  originalPrice: number;
}

/** A single chronological entry in the unified appointment timeline. */
export interface TimelineEntry {
  type:
    | 'created'
    | 'status_log'
    | 'history'
    | 'note'
    | 'reschedule'
    | 'cancellation';
  at: Date;
  data: Record<string, unknown>;
}

export type { ReminderView };

/** Attempts (first run + retries) for a window-writing transaction that loses a deadlock. */
const WINDOW_WRITE_MAX_ATTEMPTS = 4;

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
  ) {}

  // ────────────────────── Activity / audit trail ─────────────────────────── //

  /**
   * A staff-initiated appointment action worth showing in the clinic's
   * Activity log, recorded from the appointment AFTER its transaction has
   * committed.
   *
   * `entityLabel` is the booked SERVICE name ("Dental cleaning") — readable,
   * useful to search, already loaded by `findOne`, and deliberately NOT the
   * patient's name: `audit_logs` must not accumulate patient PII (see
   * `ActivityAuditService`'s rules). `after` carries only ids, a status and a
   * timestamp — never a note, a price or a contact detail.
   */
  private async recordAudit(
    action: AppointmentAuditAction,
    tenantId: string,
    appointment: Appointment,
    actorUserId: string | null,
    extra?: {
      after?: Record<string, unknown>;
      before?: Record<string, unknown>;
    },
  ): Promise<void> {
    await this.audit.record(
      action,
      tenantId,
      appointment.id,
      {
        status: appointment.status,
        startAt: appointment.start_at?.toISOString(),
        branchId: appointment.branch?.id,
        staffId: appointment.staff?.id,
        ...extra?.after,
      },
      {
        actorUserId,
        branchId: appointment.branch?.id ?? null,
        entityLabel: appointmentLabel(appointment),
        before: extra?.before ?? null,
      },
    );
  }

  // ───────────────────────────── Queries ─────────────────────────────────── //

  /**
   * Paginated, tenant-scoped list with optional filters.
   *
   * `caller` drives ownership scoping: `isScopedToOwnStaff` (not holding the
   * tenant-wide `appointments.read`) FORCES the staff filter to the caller's
   * own StaffProfile — resolved via `StaffScopeService`, the shared authority
   * also used by `DashboardSummaryService` and `PatientQueueService` — this
   * OVERRIDES whatever `query.staffId` the client sent, so a doctor can never
   * widen their own scope via the query string.
   */
  async findAll(
    tenantId: string,
    query: QueryAppointmentsDto,
    caller: AppointmentCaller,
  ) {
    const where: FindOptionsWhere<Appointment> = { tenant: { id: tenantId } };

    if (isScopedToOwnStaff(caller.permissions)) {
      const ownStaffId = await this.staffScope.resolveOwnStaffId(
        tenantId,
        caller.id,
      );
      if (!ownStaffId) {
        return { data: [], total: 0, page: query.page, limit: query.limit };
      }
      where.staff = { id: ownStaffId };
    } else if (query.staffId) {
      where.staff = { id: query.staffId };
    }

    if (query.status) where.status = query.status;

    // ── Branch authorization, then the branch FILTER ──────────────────────
    // Order matters. `query.branchId` is client input and is only ever a
    // narrowing convenience; the SCOPE below is the boundary. A restricted
    // caller who asks for a foreign branch is refused outright (403) rather
    // than silently served their own — a silent substitution would make the
    // UI show numbers that do not match what was asked for.
    const branchScope = await this.branchScope.resolve(tenantId, caller);
    if (query.branchId) {
      this.branchScope.assertBranchAllowed(branchScope, query.branchId);
      where.branch = { id: query.branchId };
    } else {
      // No requested branch: fall back to the caller's whole scope. For a
      // tenant-wide caller this is `undefined` and the property is never set,
      // so their query plan is byte-identical to before.
      const scoped = this.branchScope.branchFilter(branchScope);
      if (scoped) where.branch = scoped;
    }

    if (query.customerId) where.customer = { id: query.customerId };

    if (query.serviceIds?.length) {
      // `tenant` here is belt-and-suspenders on top of the top-level
      // `where.tenant` scope above: even if a caller passes another clinic's
      // service id, an appointment can never join to it (appointments only
      // ever link services from their own tenant), but pinning it explicitly
      // means this filter's correctness never depends on that write-path
      // invariant holding elsewhere.
      //
      // It must be a SUBQUERY on the id, not a condition on `where.services`: that relation is
      // also LOADED (`relations.services`), so filtering it inside the same join keeps only the
      // matching rows and an appointment with services [A, B] filtered by A would report just
      // [A] (BE-01). The subquery selects which appointments match and leaves the join alone.
      where.id = Raw(
        (alias) =>
          `${alias} IN (SELECT aps."appointmentId" FROM appointment_services aps
             WHERE aps."tenantId" = :svcFilterTenant AND aps."serviceId" IN (:...svcFilterIds))`,
        { svcFilterTenant: tenantId, svcFilterIds: query.serviceIds },
      );
    }

    // Zone-less bounds ("2026-12-01", "2026-12-01T00:00") are the clinic's local
    // day, not UTC midnight — resolved only when one is actually sent, so the
    // common offset-bearing call costs no extra query.
    const zoneless = [query.from, query.to].some((v) => v && isZonelessIso(v));
    const boundZone = zoneless
      ? await this.listBoundZone(tenantId, query.branchId)
      : PLATFORM_TIME_ZONE;
    const fromAt = query.from
      ? parseInstantInZone(query.from, boundZone)
      : undefined;
    const toAt = query.to ? parseInstantInZone(query.to, boundZone) : undefined;

    if (fromAt && toAt) {
      // `to` is exclusive, matching the DTO and the `to`-only branch below.
      where.start_at = And(MoreThanOrEqual(fromAt), LessThan(toAt));
    } else if (fromAt) {
      where.start_at = MoreThanOrEqual(fromAt);
    } else if (toAt) {
      where.start_at = LessThan(toAt);
    }

    const [data, total] = await this.appointments.findAndCount({
      where,
      relations: {
        branch: true,
        customer: true,
        staff: true,
        services: { service: true },
      },
      // `id` breaks ties between appointments sharing a start time (very common), so
      // paginated readers — including the partner API — never see a row twice or miss one.
      order: { start_at: query.order ?? 'DESC', id: query.order ?? 'DESC' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });

    return { data, total, page: query.page, limit: query.limit };
  }

  /**
   * Single appointment with full relations — tenant-scoped (404 otherwise).
   *
   * `caller` is optional so every INTERNAL call site (update/reschedule/
   * cancel/etc., all gated by broader permissions than `appointments.read`)
   * keeps its existing unrestricted behavior. Only the read-only controller
   * routes pass it, to additionally enforce ownership scoping: when the
   * caller holds only `appointments.read_own`, an appointment belonging to a
   * different staff member returns the SAME 404 as a cross-tenant appointment
   * — the established IDOR-safe pattern in this codebase (see StaffController
   * docs) — never a distinguishable "exists but forbidden" response.
   */
  async findOne(
    tenantId: string,
    id: string,
    caller?: AppointmentCaller,
  ): Promise<Appointment> {
    const appointment = await this.appointments.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: {
        branch: true,
        customer: true,
        staff: true,
        services: { service: true },
        booked_by: true,
      },
    });
    if (!appointment) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Appointment not found',
      });
    }

    if (caller && isScopedToOwnStaff(caller.permissions)) {
      const ownStaffId = await this.staffScope.resolveOwnStaffId(
        tenantId,
        caller.id,
      );
      if (!ownStaffId || appointment.staff?.id !== ownStaffId) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Appointment not found',
        });
      }
    }

    // Branch boundary for a single record (IDOR). 404, not 403: unlike a
    // requested `branchId` filter, the id here identifies a RECORD, and a
    // record outside the caller's branch must be indistinguishable from one
    // that does not exist — the same discipline the ownership check above
    // uses two lines up.
    if (caller) {
      const scope = await this.branchScope.resolve(tenantId, caller);
      if (!this.branchScope.isAllowed(scope, appointment.branch?.id)) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Appointment not found',
        });
      }
    }

    return appointment;
  }

  /**
   * Names the provider on dashboard reads. Loaded apart from the appointments so
   * that only the account's id and full name ever leave the server; a removed
   * staff member still names their past appointments.
   */
  async withStaffNames<T extends { staff?: StaffProfile | null }>(
    tenantId: string,
    rows: T[],
  ): Promise<T[]> {
    const ids = [
      ...new Set(rows.flatMap((r) => (r.staff ? [r.staff.id] : []))),
    ];
    if (!ids.length) return rows;
    const found = await this.appointments.manager.find(StaffProfile, {
      where: { id: In(ids), tenant: { id: tenantId } },
      relations: { user: true },
      select: { id: true, user: { id: true, full_name: true } },
      withDeleted: true,
    });
    const users = new Map(found.map((s) => [s.id, s.user]));
    for (const row of rows) {
      const user = row.staff && users.get(row.staff.id);
      if (row.staff && user) row.staff.user = user;
    }
    return rows;
  }

  /**
   * Runs a transaction that writes an appointment's time window, re-running it
   * when Postgres aborts it as a deadlock victim (40P01).
   *
   * WHY: `appointments_no_overlap` is an EXCLUDE constraint. When several writers
   * race into the same window, each can end up waiting on another's uncommitted
   * row; the server breaks the cycle by aborting one with 40P01 instead of the
   * usual 23P01. That abort is a lost race, not a fault, but it used to escape as
   * an opaque 500 DATABASE_ERROR. The aborted transaction is rolled back in full
   * (usage reservation included), so re-running `work` is safe, and on the retry
   * the loser sees the winner's committed row and gets the proper 409
   * SLOT_ALREADY_BOOKED. Bounded: after the last attempt the error propagates
   * unchanged. `work` must keep every side effect inside the transaction.
   */
  private async windowWriteTransaction<T>(
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.dataSource.transaction(work);
      } catch (err) {
        if (!isDeadlockDetected(err) || attempt >= WINDOW_WRITE_MAX_ATTEMPTS) {
          throw err;
        }
        this.logger.warn(
          `[appointment-write] deadlock victim (40P01), retrying transaction (attempt ${attempt}/${WINDOW_WRITE_MAX_ATTEMPTS})`,
        );
        // Jitter so the surviving racers do not collide again in lock-step.
        await new Promise((resolve) =>
          setTimeout(resolve, 20 + Math.floor(Math.random() * 60)),
        );
      }
    }
  }

  // ───────────────────────────── Creation ────────────────────────────────── //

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
    const branch = await this.assertBranch(reads, tenantId, dto.branchId);
    await this.assertCustomer(reads, tenantId, dto.customerId);
    const staff = await this.assertStaffAtBranch(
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
      await this.assertStaffBookableForAppointments(reads, tenantId, staff);
    }
    const services = await this.loadServices(
      reads,
      tenantId,
      dto.branchId,
      dto.serviceIds,
    );
    if (dto.mainCategoryId) {
      await this.assertServicesInMainCategory(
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
    const { endAt, totalAmount } = this.computeWindowAndTotal(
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
    this.assertChronological(startAt, endAt, isAssistantSource);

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
    const paymentDue = await this.isOnlinePaymentDue(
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
    const bookingCurrency = await this.resolveBookingCurrency(
      dto.currency,
      tenantId,
      bookingSettings,
    );

    // ── Phase 2: the write — quota admission + the four INSERTs, nothing else ─
    // Atomicity is unchanged: the usage increment and every row this booking
    // creates still commit or roll back together, and a 23P01 from the
    // exclusion constraint still undoes the increment.
    const created = await this.windowWriteTransaction(async (manager) => {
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

      await this.persistServices(manager, tenantId, saved, services);
      await this.writeStatusLog(manager, tenantId, saved, status, userId);
      await this.writeHistory(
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
    });

    const appointment = await this.findOne(tenantId, created.id);

    // Activity trail — AFTER the transaction has committed, so an audit
    // failure can never turn a successful booking into a failed one.
    // PUBLIC_AI is excluded: the public-booking and waitlist-acceptance flows
    // that use it already record their own dedicated action, and logging both
    // would show one real-world booking as two entries.
    if (appointment.source !== AppointmentSource.PUBLIC_AI) {
      await this.recordAudit(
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
    await this.windowWriteTransaction(async (manager) => {
      const appointment = await this.loadForWrite(manager, tenantId, id);
      this.assertNotTerminal(appointment, 'updated');

      const changes: string[] = [];
      let availabilityAffected = false;

      if (dto.branchId && dto.branchId !== appointment.branch?.id) {
        await this.assertBranch(manager, tenantId, dto.branchId);
        appointment.branch = { id: dto.branchId } as Branch;
        changes.push('branch reassigned');
        availabilityAffected = true;
      }

      if (dto.staffId && dto.staffId !== appointment.staff?.id) {
        // Validate against the branch the appointment will END UP at — a branch
        // reassignment in the same call has already been applied above, so
        // moving both at once is checked as the pair it actually is.
        const next = await this.assertStaffAtBranch(
          manager,
          tenantId,
          appointment.branch!.id,
          dto.staffId,
          appointment.source === AppointmentSource.PUBLIC_AI,
        );
        await this.assertStaffBookableForAppointments(manager, tenantId, next);
        if (next.is_medical_provider) {
          await assertProviderCompatible(
            manager,
            tenantId,
            next.id,
            options.nextServiceIds ??
              (await this.bookedServiceIds(manager, appointment.id)),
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
        await this.assertStaffAtBranch(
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
        await this.writeHistory(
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

    const appointment = await this.findOne(tenantId, id);
    if (madeChanges) {
      // `changes` are already the human-readable field summaries this method
      // built for its own history row — reusing them means the Activity log's
      // "what changed" answer never drifts from the appointment timeline's.
      await this.recordAudit(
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
    await this.windowWriteTransaction(async (manager) => {
      const appointment = await this.loadForWrite(manager, tenantId, id);
      this.assertNotTerminal(appointment, 'modified');
      await this.assertNotPaid(manager, tenantId, appointment.id);

      // Priced at the appointment's OWN branch, so replacing the service set
      // never silently re-prices it off the clinic-wide `base_price`.
      const services = await this.loadServices(
        manager,
        tenantId,
        appointment.branch!.id,
        dto.serviceIds,
        // D5 refuses NEW services of a switched-off category; one already on
        // this appointment may stay, so re-saving it never fails.
        new Set(await this.bookedServiceIds(manager, appointment.id)),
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

      const { endAt, totalAmount } = this.computeWindowAndTotal(
        appointment.start_at,
        services,
      );
      this.assertChronological(appointment.start_at, endAt);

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

      await this.persistServices(manager, tenantId, appointment, services);
      await this.writeHistory(
        manager,
        tenantId,
        appointment,
        appointment.status,
        appointment.status,
        userId,
        `Services updated (${services.length} service(s))`,
      );
    });

    return this.findOne(tenantId, id);
  }

  // ─────────────────────────── Status lifecycle ──────────────────────────── //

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
    const appointment = await this.loadForWrite(manager, tenantId, id);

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

    this.assertTransition(appointment.status, dto.status);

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
      await this.recordSale(manager, tenantId, appointment.id, userId);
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

    await this.writeStatusLog(
      manager,
      tenantId,
      appointment,
      dto.status,
      userId,
    );
    await this.writeHistory(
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
    const updated = await this.findOne(tenantId, id);
    await this.recordAudit(
      APPOINTMENT_AUDIT_ACTION.STATUS_CHANGED,
      tenantId,
      updated,
      userId,
      // `before.status` is what makes this row answer "what changed" — the
      // read projection surfaces the changed KEY NAMES from before/after.
      { before: { status: previousStatus } },
    );
    this.emitStatusEvent(tenantId, updated, status);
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
      const appointment = await this.loadForWrite(manager, tenantId, id);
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

    await this.recordAudit(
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
      const appointment = await this.loadForWrite(manager, tenantId, id);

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

      await this.writeStatusLog(
        manager,
        tenantId,
        appointment,
        AppointmentStatus.CANCELLED,
        userId,
      );
      await this.writeHistory(
        manager,
        tenantId,
        appointment,
        previous,
        AppointmentStatus.CANCELLED,
        userId,
        dto.reason ? `Cancelled: ${dto.reason}` : 'Cancelled',
      );
    });

    await this.releaseBookingUnit(tenantId, bookedAt);
    const cancelled = await this.findOne(tenantId, id);
    // STAFF origin only — a patient cancelling through their signed link goes
    // through `PatientCancellationService`, which records
    // `appointment.cancelled_by_patient` itself. Emitting here too would show
    // one cancellation twice.
    if (origin === AppointmentActionOrigin.STAFF || userId) {
      await this.recordAudit(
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

    await this.windowWriteTransaction(async (manager) => {
      const appointment = await this.loadForWrite(manager, tenantId, id);
      this.assertNotTerminal(appointment, 'rescheduled');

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
      this.assertChronological(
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

      await this.writeHistory(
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

    const rescheduled = await this.findOne(tenantId, id);
    // STAFF origin only — the patient-facing path records
    // `appointment.rescheduled_by_patient` itself (same reasoning as cancel).
    // An identified actor (the assistant's bot user acting for a patient, GAP-18)
    // is still audited here; a signed-link patient has no actor and audits itself.
    if (origin === AppointmentActionOrigin.STAFF || userId) {
      await this.recordAudit(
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
      await this.loadForWrite(manager, tenantId, id);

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

  async listNotes(
    tenantId: string,
    id: string,
    caller?: AppointmentCaller,
  ): Promise<AppointmentNote[]> {
    await this.findOne(tenantId, id, caller); // throws 404 if not owned & caller lacks full read
    return this.notes.find({
      where: { appointment: { id }, tenant: { id: tenantId } },
      relations: { user: true },
      order: { created_at: 'DESC' },
    });
  }

  // ───────────────────────────── Timeline ────────────────────────────────── //

  /** Unified, chronological audit trail merged from every audit table. */
  async getTimeline(
    tenantId: string,
    id: string,
    caller?: AppointmentCaller,
  ): Promise<TimelineEntry[]> {
    const appointment = await this.findOne(tenantId, id, caller);

    const scope = { appointment: { id }, tenant: { id: tenantId } } as const;

    const [history, statusLogs, notes, reschedules, cancellations] =
      await Promise.all([
        this.history.find({ where: scope, order: { created_at: 'ASC' } }),
        this.statusLogs.find({ where: scope, order: { created_at: 'ASC' } }),
        this.notes.find({
          where: scope,
          relations: { user: true },
          order: { created_at: 'ASC' },
        }),
        this.reschedules.find({
          where: scope,
          relations: { rescheduled_by: true },
          order: { created_at: 'ASC' },
        }),
        this.cancellations.find({
          where: scope,
          relations: { cancelled_by: true },
          order: { created_at: 'ASC' },
        }),
      ]);

    const entries: TimelineEntry[] = [
      {
        type: 'created',
        at: appointment.created_at,
        data: { status: AppointmentStatus.PENDING_PAYMENT },
      },
      ...history.map<TimelineEntry>((h) => ({
        type: 'history',
        at: h.created_at,
        data: {
          oldStatus: h.old_status,
          newStatus: h.new_status,
          note: h.note,
          changedBy: h.changed_by,
        },
      })),
      ...statusLogs.map<TimelineEntry>((s) => ({
        type: 'status_log',
        at: s.created_at,
        data: { status: s.status, triggeredBy: s.triggered_by },
      })),
      ...notes.map<TimelineEntry>((n) => ({
        type: 'note',
        at: n.created_at,
        data: { content: n.content, author: n.user?.id },
      })),
      ...reschedules.map<TimelineEntry>((r) => ({
        type: 'reschedule',
        at: r.created_at,
        data: { reason: r.reason, by: r.rescheduled_by?.id },
      })),
      ...cancellations.map<TimelineEntry>((c) => ({
        type: 'cancellation',
        at: c.created_at,
        data: {
          reason: c.reason,
          by: c.cancelled_by?.id,
          refundAmount: c.refund_amount,
        },
      })),
    ];

    return entries.sort((a, b) => a.at.getTime() - b.at.getTime());
  }

  // ───────────────────────────── Reminders ───────────────────────────────── //

  /**
   * Spec 014 (Clinic Platform Completion) — T055 (S3, FR-M015). Projects
   * from `scheduled_notifications` filtered by the `source_ref` convention
   * `ReminderSchedulerService` writes under (`appointment-reminder:{id}:%`)
   * — no new storage. Reuses `findOne`'s existing tenant/ownership check
   * (cross-tenant → 404) exactly like `getTimeline` above.
   */
  async listReminders(
    tenantId: string,
    id: string,
    caller?: AppointmentCaller,
  ): Promise<ReminderView[]> {
    await this.findOne(tenantId, id, caller);

    return listAppointmentReminders(this.scheduledNotifications, tenantId, id);
  }

  // ─────────────────── Payment outcome (system-triggered) ────────────────── //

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
      const appointment = await this.loadForWrite(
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
        await this.writeStatusLog(
          manager,
          tenantId,
          appointment,
          AppointmentStatus.CONFIRMED,
          triggeredBy,
        );
        await this.writeHistory(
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
      const updated = await this.findOne(tenantId, appointmentId);
      this.emitStatusEvent(tenantId, updated, AppointmentStatus.CONFIRMED);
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
      const appointment = await this.loadForWrite(manager, tenantId, id);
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
      await this.writeStatusLog(
        manager,
        tenantId,
        appointment,
        AppointmentStatus.CANCELLED,
        null,
      );
      await this.writeHistory(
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
      await this.releaseBookingUnit(tenantId, bookedAt);
      const cancelled = await this.findOne(tenantId, id);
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
   * GAP-04 — gives the monthly appointment unit back when a booking is cancelled
   * or its payment hold expires. `create` consumes one unit up front; without
   * this a script (or an ordinary no-pay visitor) burned a clinic's monthly
   * quota permanently, with nothing ever returned.
   *
   * Only a booking made in the CURRENT usage month is returned: usage is counted
   * per calendar month, so a unit consumed in an earlier month is already part of
   * that closed month, and releasing it now would wrongly lower this month's
   * count. Runs after the cancellation committed (a cancellation is terminal, so
   * this happens at most once per booking) and is best-effort — a failure here
   * must never undo or fail a cancellation that already took effect.
   */
  private async releaseBookingUnit(
    tenantId: string,
    bookedAt: Date | undefined,
  ): Promise<void> {
    if (!bookedAt || currentPeriodMonth(bookedAt) !== currentPeriodMonth()) {
      return;
    }
    try {
      await this.usage.release(tenantId, USAGE_METRIC.APPOINTMENTS, 1);
    } catch (err) {
      this.logger.warn(
        `releaseBookingUnit: tenant ${tenantId} could not be refunded its appointment unit: ${(err as Error).message}`,
      );
    }
  }

  // ───────────────────────────── Delete ──────────────────────────────────── //

  /**
   * Soft-delete an appointment. Only permitted for already-closed records
   * (CANCELLED / NO_SHOW) — active or completed appointments are preserved for
   * reporting and must be cancelled first.
   */
  async remove(tenantId: string, userId: string, id: string): Promise<void> {
    // SEC-02 — tenant AND branch scoped (404 for a sibling branch's record).
    await this.dataSource.transaction(async (manager) => {
      const appointment = await this.loadForWrite(manager, tenantId, id);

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

  /**
   * Loads an appointment (minimal relations) for a write, tenant-scoped —
   * AND branch-scoped.
   *
   * This is the single chokepoint every mutation reaches (update, cancel,
   * reschedule, status change, notes, service edits), which is exactly why
   * the branch boundary belongs here: one check covers all six instead of six
   * checks that can each be forgotten. Without it a branch-restricted caller
   * could cancel or reschedule another branch's appointment by UUID — the
   * read path being scoped is not enough, because ids leak (emails, exports,
   * a previous assignment).
   *
   * The principal comes from `resolveCurrent` (the request-scoped
   * `TenantContextService` store) rather than a threaded parameter: two of
   * the six callers also run for PATIENTS with `userId === null` and for
   * background jobs, where there is no staff principal to thread. Those paths
   * resolve to tenant-wide, which is correct — a patient acting on their own
   * appointment is not a branch-restricted staff member.
   */
  private async loadForWrite(
    manager: EntityManager,
    tenantId: string,
    id: string,
  ): Promise<Appointment> {
    // CR-39: take the row lock BEFORE reading it. Every caller reads, mutates and `save()`s, and
    // `save()` rewrites each column that differs from what was read - so a cancel and a payment
    // outcome (CANCELLED vs CONFIRMED/PAID) committing around each other overwrote one another.
    // Locking serialises them; the second one now reads the first one's committed state. The lock
    // is a separate join-free query: `FOR UPDATE` cannot be applied across the nullable side of the
    // outer joins the relations below produce (same shape as lockRequestByPayment).
    await manager
      .getRepository(Appointment)
      .createQueryBuilder('a')
      .select('a.id')
      .where('a.id = :id', { id })
      .andWhere('a."tenantId" = :tenantId', { tenantId })
      .setLock('pessimistic_write')
      .getOne();

    const appointment = await manager.getRepository(Appointment).findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { staff: true, branch: true },
    });
    if (!appointment) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Appointment not found',
      });
    }

    const scope = await this.branchScope.resolveCurrent(tenantId);
    if (!this.branchScope.isAllowed(scope, appointment.branch?.id)) {
      // 404 for the same reason as `findOne`: a record outside the caller's
      // branch must not be distinguishable from one that does not exist.
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Appointment not found',
      });
    }
    return appointment;
  }

  /**
   * Validates a branch id supplied by the CLIENT — on create, and on the
   * branch-reassignment path of `update`.
   *
   * Two independent checks, both required: the branch must belong to this
   * tenant and be active (existing behaviour), and it must be inside the
   * caller's branch scope (new). Without the second, a branch-restricted
   * caller could book into — or move an appointment out to — a branch they do
   * not run, which is a write-side escape from the read scoping above.
   */
  private async assertBranch(
    manager: EntityManager,
    tenantId: string,
    branchId: string,
  ): Promise<Branch> {
    // Returns the row rather than `exists`: `create` also needs this branch's
    // `timezone` to snapshot onto the booking, and used to read the SAME row a
    // second time to get it. Identical predicate, identical failure mode, one
    // round trip instead of two.
    const branch = await manager.getRepository(Branch).findOne({
      where: { id: branchId, tenant: { id: tenantId }, is_active: true },
      select: { id: true, timezone: true },
    });
    if (!branch) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Branch not found or inactive for this clinic',
      });
    }
    this.branchScope.assertBranchAllowed(
      await this.branchScope.resolveCurrent(tenantId),
      branchId,
    );
    return branch;
  }

  private async assertCustomer(
    manager: EntityManager,
    tenantId: string,
    customerId: string,
  ): Promise<void> {
    const exists = await manager.getRepository(Customer).exists({
      where: { id: customerId, tenant: { id: tenantId } },
    });
    if (!exists) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Customer not found for this clinic',
      });
    }
  }

  /**
   * Rejects a staff member who may not be booked at all: neither an enabled
   * medical provider nor a branch manager / nurse (e.g. a receptionist, or an
   * owner who has not enabled a medical profile).
   *
   * This is the server-side half of the provider picker: both apply
   * `eligibleProviderSql`, so a hand-crafted `POST /appointments` fails here
   * whatever the UI offered. Run on CREATE and when an update RE-ASSIGNS the
   * staff member; an unchanged one on an existing appointment is not re-checked.
   * `staff` is the tenant-validated row `assertStaffAtBranch` returned.
   */
  private async assertStaffBookableForAppointments(
    manager: EntityManager,
    tenantId: string,
    staff: StaffProfile,
  ): Promise<void> {
    if (staff.is_medical_provider) return;
    if (await isEligibleProvider(manager, tenantId, staff.id)) return;
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message:
        'This staff member cannot be booked for appointments. Choose a medical provider, branch manager, or nurse.',
      publicContext: { staffId: staff.id },
    });
  }

  private async bookedServiceIds(
    manager: EntityManager,
    appointmentId: string,
  ): Promise<string[]> {
    const rows = await manager.getRepository(AppointmentServiceEntity).find({
      where: { appointment: { id: appointmentId } },
      relations: { service: true },
    });
    return rows.flatMap((r) => (r.service ? [r.service.id] : []));
  }

  /**
   * F-4 / F-3 — validates the doctor against the TENANT *and* the BRANCH.
   *
   * This check used to be tenant-only. `StaffProfile` has no branch relation, so
   * the only structural link is `staff_schedules.branchId` — and it was
   * consulted solely inside `AvailabilityService`, which fails OPEN when a staff
   * member has no positive windows (`ENFORCE_AVAILABILITY_WHEN_UNDEFINED =
   * false`). "No schedule at this branch" therefore meant "no constraint", and a
   * doctor who works only at branch A could be booked at branch B at any hour.
   *
   * Explicit configuration wins, exactly as for branch-scoped services: a doctor
   * with schedules SOMEWHERE must have one HERE; a doctor with none anywhere is
   * unconfigured legacy data and is allowed through, so clinics that book
   * manually without maintaining schedules are not broken by this. `strict`
   * (used by the public AI flow) removes that allowance.
   *
   * Runs against the transaction's `manager`, so it sees the same snapshot the
   * rest of the booking does.
   */
  private async assertStaffAtBranch(
    manager: EntityManager,
    tenantId: string,
    branchId: string,
    staffId: string,
    strict: boolean,
  ): Promise<StaffProfile> {
    const staff = await manager.getRepository(StaffProfile).findOne({
      where: { id: staffId, tenant: { id: tenantId } },
    });
    if (!staff) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Staff member not found for this clinic',
      });
    }

    const atBranch = await manager.getRepository(StaffSchedule).exists({
      where: {
        tenant: { id: tenantId },
        staff: { id: staffId },
        branch: { id: branchId },
        is_active: true,
      },
    });
    if (atBranch) return staff;

    if (!strict) {
      const anywhere = await manager.getRepository(StaffSchedule).exists({
        where: {
          tenant: { id: tenantId },
          staff: { id: staffId },
          is_active: true,
        },
      });
      if (!anywhere) return staff;
    }

    throw new AppError(ErrorCode.CONFLICT, {
      message: 'This staff member does not work at the selected branch',
      publicContext: { branchId, staffId },
    });
  }

  /**
   * Loads + validates services within the tenant AND the branch, resolving the
   * price that actually applies at that branch.
   *
   * F-5 — `Service` has no branch relation, so this used to be tenant-only and
   * always priced from `Service.base_price`. But `service_prices (serviceId,
   * branchId, price, is_active)` has existed since the baseline schema with
   * `UNIQUE(serviceId, branchId)`; nothing read it, so a clinic could neither
   * restrict a service to certain branches nor price it per branch — a
   * configured branch price was silently ignored at booking time.
   *
   * The rule (D1), explicit configuration wins:
   *  - service HAS active `service_prices` rows → it is offered only at those
   *    branches, at that branch's price;
   *  - service has NONE → unconfigured legacy data, offered everywhere at
   *    `base_price`.
   *
   * So clinics that never configure branch pricing are unaffected, and clinics
   * that do get real per-branch restriction. The resolved price is what gets
   * snapshotted onto the appointment and summed into the total — the amount is
   * therefore always server-derived, never influenced by the caller.
   */
  /**
   * The booking form picks a MAIN category first, then services under it. The
   * client constrains the list, but a crafted request must not attach a service
   * from another category: every service's category has to be the main category
   * itself or one of its direct subcategories (same tenant).
   */
  private async assertServicesInMainCategory(
    manager: EntityManager,
    tenantId: string,
    mainCategoryId: string,
    serviceIds: string[],
  ): Promise<void> {
    if (serviceIds.length === 0) return;
    const rows: { id: string }[] = await manager.query(
      `SELECT s.id
         FROM services s
         JOIN service_categories c ON c.id = s."categoryId"
        WHERE s."tenantId" = $1 AND s.id = ANY($2)
          AND c."tenantId" = $1
          AND (c.id = $3 OR c."parentId" = $3)`,
      [tenantId, serviceIds, mainCategoryId],
    );
    if (rows.length !== serviceIds.length) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'One or more services do not belong to the selected category',
      });
    }
  }

  private async loadServices(
    manager: EntityManager,
    tenantId: string,
    branchId: string,
    serviceIds: string[] | undefined,
    alreadyBooked: ReadonlySet<string> = new Set(),
  ): Promise<PricedService[]> {
    if (!serviceIds || serviceIds.length === 0) return [];

    const services = await manager.getRepository(Service).find({
      where: { id: In(serviceIds), tenant: { id: tenantId }, is_active: true },
    });

    if (services.length !== serviceIds.length) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'One or more services were not found or are inactive',
      });
    }

    // FND-012/AD-11: variable pricing is BLOCKED, not built — there is no
    // booking-time pricing mechanism (the operator would need to enter a
    // price at time of service, a workflow this feature does not add). A
    // VARIABLE service's `base_price` is null by design; without this check
    // `computeWindowAndTotal`/`persistServices`'s `base_price ?? 0` would
    // silently record the booking at a zero price. Shared by both `create`
    // and `setServices` (both call this method).
    const variable = services.filter(
      (s) => s.pricing_type === PricingType.VARIABLE,
    );
    if (variable.length > 0) {
      throw new AppError(ErrorCode.VARIABLE_PRICING_UNSUPPORTED, {
        publicContext: { serviceIds: variable.map((s) => s.id) },
      });
    }

    // D5 (2026-12-16): the category rule the catalog and the assistant read
    // (`offerable-service.filter.ts`) now also holds on the write, for every
    // caller of `create`/`setServices` — no channel books around it.
    const disabled = await servicesInUnselectedCategories(
      manager,
      tenantId,
      services.map((s) => s.id).filter((id) => !alreadyBooked.has(id)),
    );
    if (disabled.length > 0) {
      throw new AppError(ErrorCode.SERVICE_CATEGORY_DISABLED, {
        publicContext: { serviceIds: disabled },
      });
    }

    return this.resolveBranchPrices(manager, tenantId, branchId, services);
  }

  /**
   * Applies the branch-service rule above and returns each service with the
   * price that governs at `branchId`. Throws when a service is configured for
   * other branches but not this one.
   */
  private async resolveBranchPrices(
    manager: EntityManager,
    tenantId: string,
    branchId: string,
    services: Service[],
  ): Promise<PricedService[]> {
    const ids = services.map((s) => s.id);

    // The branch catalogue rule's TS twin (`services/branch-catalog.ts`), the
    // same rule the catalogue and the assistants read in SQL (audit S-04).
    const offers = resolveBranchOffers(
      await loadBranchPriceRows(manager, tenantId, ids),
      ids,
      branchId,
    );

    const notOffered = services.filter((s) => !offers.get(s.id)?.offered);
    if (notOffered.length > 0) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'One or more services are not offered at the selected branch',
        publicContext: { branchId, serviceIds: notOffered.map((s) => s.id) },
      });
    }

    // Offers (services/service-pricing.ts) are evaluated against THIS instant,
    // so a booking made inside an offer window is priced at the offer and the
    // snapshot below keeps that price even after the offer expires (D2).
    const at = new Date();
    return services.map((service) => {
      const priced = resolveEffectivePrice(
        service,
        at,
        offers.get(service.id)?.branchPrice,
      );
      return {
        service,
        price: priced.effectivePrice ?? 0,
        originalPrice: priced.originalPrice ?? 0,
      };
    });
  }

  /** Snapshots each service's BRANCH price + duration onto the appointment. */
  private async persistServices(
    manager: EntityManager,
    tenantId: string,
    appointment: Appointment,
    services: PricedService[],
  ): Promise<void> {
    if (!services.length) return;

    const repo = manager.getRepository(AppointmentServiceEntity);
    const rows = services.map(({ service, price, originalPrice }) =>
      repo.create({
        appointment: { id: appointment.id } as Appointment,
        service: { id: service.id } as Service,
        tenant: { id: tenantId } as Tenant,
        price,
        original_price: originalPrice,
        duration_minutes: service.duration_minutes,
      }),
    );
    await repo.save(rows);
  }

  /**
   * Zone used to read a zone-less list bound: the filtered branch's zone, else
   * the tenant's default, else Asia/Riyadh.
   */
  private async listBoundZone(
    tenantId: string,
    branchId?: string,
  ): Promise<string> {
    const branch = branchId
      ? await this.dataSource.getRepository(Branch).findOne({
          where: { id: branchId, tenant: { id: tenantId } },
          select: { id: true, timezone: true },
        })
      : null;
    if (branch?.timezone) return clinicTimezoneOrDefault(null, branch.timezone);
    const tenant = await this.dataSource.getRepository(Tenant).findOne({
      where: { id: tenantId },
      select: { id: true, default_timezone: true },
    });
    return clinicTimezoneOrDefault(tenant?.default_timezone);
  }

  /** Computes end time (from services unless explicit) and the total amount. */
  private computeWindowAndTotal(
    startAt: Date,
    services: PricedService[],
    explicitEndAt?: string,
  ): { endAt: Date; totalAmount: number | undefined } {
    const totalMinutes = services.reduce(
      (sum, { service }) => sum + (service.duration_minutes ?? 0),
      0,
    );
    // Branch-resolved prices, so the total is what the clinic actually charges
    // at THIS branch — and is derived server-side in every case.
    // Summed in integer cents so `0.1 + 0.2` style float drift never reaches
    // the stored total (PSR-07).
    const totalAmount = services.length
      ? sumMoney(services.map(({ price }) => price))
      : undefined;

    let endAt: Date;
    if (explicitEndAt) {
      endAt = new Date(explicitEndAt);
    } else if (totalMinutes > 0) {
      endAt = new Date(startAt.getTime() + totalMinutes * 60_000);
    } else {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Provide endAt or at least one service to derive the duration',
      });
    }

    return { endAt, totalAmount };
  }

  /**
   * Is an ONLINE payment actually expected for this booking?
   *
   * Three independent ways the answer is no, all of which previously still
   * produced a `PENDING_PAYMENT` booking that nothing could ever advance:
   *   1. the patient has health insurance — never charged online, by policy;
   *   2. there is nothing payable (no services, or a zero total); or
   *   3. the clinic does not collect online payment at all
   *      (`tenant_settings.payment_required = false`); or
   *   4. the clinic WANTS online payment but cannot take one: on Tap, the
   *      booking-payments flag is off, or the clinic has no APPROVED Tap
   *      merchant to settle to (`OnlinePaymentCapabilityService`). A patient
   *      must never be left holding a PENDING_PAYMENT booking with no way to pay
   *      it — it is confirmed as "pay at the clinic" instead, exactly like (3).
   *      Not on Tap, this adds nothing: the legacy / simulator flow is untouched.
   *
   * Read through the transaction's manager so the decision is taken on the same
   * snapshot as the rest of the booking. A missing settings row is treated as
   * "payment required", preserving the column's own default rather than
   * silently confirming bookings for a clinic whose settings never got created.
   */
  /**
   * The booking's currency, server-set (spec 018, T6 / FR-004b, plan R19).
   * Always the clinic's configured currency. A client-supplied `currency` is
   * deprecated: accepted, ignored, and — when it differs — logged so callers
   * (frontend, AI tools, integrations) can be found before the field is
   * rejected in a later release. The log carries no patient data.
   */
  private async resolveBookingCurrency(
    requested: string | undefined,
    tenantId: string,
    bookingSettings: () => Promise<BookingTenantSettings>,
  ): Promise<string> {
    const configured = (await bookingSettings()).currency;
    // `tenant_settings.currency` is an unbounded varchar but the booking column is
    // varchar(3): a malformed legacy value (e.g. "Saudi Riyal") used to reach the
    // INSERT and fail there as SQLSTATE 22001 → an opaque 500 DATABASE_ERROR.
    // Refuse it up front, clearly, before anything is written. Never substitute
    // another currency — that would silently mislabel the clinic's money.
    const clinicCurrency = normalizeCurrencyCode(configured);
    if (clinicCurrency === null) {
      this.logger.error(
        `[booking-currency] clinic currency is not a 3-letter code (tenant=${tenantId}, stored=${JSON.stringify(configured)}); booking refused`,
      );
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          "The clinic's currency setting is invalid. Set it to a 3-letter code such as SAR in the clinic settings, then try again.",
        publicContext: { field: 'currency' },
      });
    }
    if (
      requested !== undefined &&
      requested.trim().toUpperCase() !== clinicCurrency
    ) {
      this.logger.warn(
        `[booking-currency] deprecated client currency ignored (tenant=${tenantId}, requested=${requested}, stored=${clinicCurrency})`,
      );
    }
    return clinicCurrency;
  }

  private async isOnlinePaymentDue(
    manager: EntityManager,
    settings: () => Promise<BookingTenantSettings>,
    tenantId: string,
    hasInsurance: boolean,
    totalAmount: number | undefined,
  ): Promise<boolean> {
    if (hasInsurance) return false;
    if (!totalAmount || totalAmount <= 0) return false;

    if (!(await settings()).paymentRequired) return false;

    // The clinic asks for online payment — but can it actually take one?
    const capability = await this.onlinePayments.resolve(tenantId, manager);
    return capability.available;
  }

  /**
   * `enforceNotPast` (PD-6, AI-027): the assistant's own booking path
   * (`AppointmentSource.WHATSAPP_BOT` / `PUBLIC_AI`) additionally rejects a
   * well-formed but past `startAt` — a conversational agent producing a
   * past-dated appointment is plausible only as a defect, unlike deliberate
   * staff/admin backdating on every other path, which stays permitted
   * (`enforceNotPast` defaults to `false` for every other caller).
   */
  private assertChronological(
    startAt: Date,
    endAt: Date,
    enforceNotPast = false,
  ): void {
    if (
      Number.isNaN(startAt.getTime()) ||
      Number.isNaN(endAt.getTime()) ||
      endAt <= startAt
    ) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Appointment end time must be after the start time',
      });
    }
    if (enforceNotPast && startAt.getTime() < Date.now()) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Appointment start time must not be in the past',
      });
    }
  }

  /**
   * D1: the ONE writer of a sale (see `recordSaleForCompletedVisit`). Called
   * inside `changeStatus(→ COMPLETED)`'s transaction with the appointment row
   * already locked by `loadForWrite`.
   */
  private async recordSale(
    manager: EntityManager,
    tenantId: string,
    appointmentId: string,
    userId: string | null | undefined,
  ): Promise<void> {
    await recordSaleForCompletedVisit(manager, tenantId, appointmentId, userId);
  }

  /**
   * PSR-06: a booking whose fee is already captured (counter or online) or
   * held by an in-flight online charge must not be re-priced — its
   * `total_amount` would drift from the money actually taken/requested. An
   * abandoned PENDING attempt older than the in-flight window does not block.
   */
  private async assertNotPaid(
    manager: EntityManager,
    tenantId: string,
    appointmentId: string,
  ): Promise<void> {
    const rows: unknown[] = await manager.query(
      `SELECT 1 FROM payments
        WHERE "tenantId" = $1 AND "appointmentId" = $2 AND deleted_at IS NULL
          AND (status IN (${COLLECTED_PAYMENT_STATUSES_SQL})
               OR (status = 'PENDING'
                   AND created_at > now() - make_interval(mins => ${inFlightPaymentWindowMinutes()})))
        LIMIT 1`,
      [tenantId, appointmentId],
    );
    if (rows.length > 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'This booking already has a payment, so its services and price can no longer be changed',
        publicContext: { reason: 'APPOINTMENT_HAS_PAYMENT' },
      });
    }
  }

  private assertNotTerminal(appointment: Appointment, verb: string): void {
    if (TERMINAL_STATUSES.includes(appointment.status)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `A ${appointment.status} appointment cannot be ${verb}`,
      });
    }
  }

  private assertTransition(
    from: AppointmentStatus,
    to: AppointmentStatus,
  ): void {
    if (from === to) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `Appointment is already in status "${to}"`,
      });
    }
    if (!ALLOWED_TRANSITIONS[from].includes(to)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `Illegal status transition: ${from} → ${to}`,
        publicContext: { allowed: ALLOWED_TRANSITIONS[from] },
      });
    }
  }

  private async writeStatusLog(
    manager: EntityManager,
    tenantId: string,
    appointment: Appointment,
    status: AppointmentStatus,
    triggeredBy: string | null,
  ): Promise<void> {
    const repo = manager.getRepository(AppointmentStatusLog);
    await repo.save(
      repo.create({
        appointment: { id: appointment.id } as Appointment,
        tenant: { id: tenantId } as Tenant,
        status,
        // A patient-initiated action (T029) has no staff actor at all —
        // `triggered_by` is a plain nullable column, not a FK, so NULL is
        // the correct value rather than a placeholder id.
        triggered_by: triggeredBy ?? undefined,
      }),
    );
  }

  private async writeHistory(
    manager: EntityManager,
    tenantId: string,
    appointment: Appointment,
    oldStatus: AppointmentStatus | undefined,
    newStatus: AppointmentStatus,
    changedBy: string | null,
    note?: string,
  ): Promise<void> {
    const repo = manager.getRepository(AppointmentHistory);
    await repo.save(
      repo.create({
        appointment: { id: appointment.id } as Appointment,
        tenant: { id: tenantId } as Tenant,
        // Same reasoning as writeStatusLog above — a plain nullable uuid
        // column, not a FK, so a patient-initiated action correctly stores
        // NULL rather than an invalid placeholder.
        changed_by: changedBy ?? undefined,
        old_status: oldStatus,
        new_status: newStatus,
        note,
      }),
    );
  }

  private emitStatusEvent(
    tenantId: string,
    appointment: Appointment,
    status: AppointmentStatus,
  ): void {
    const customerId = appointment.customer!.id;
    const id = appointment.id;

    switch (status) {
      case AppointmentStatus.CONFIRMED:
        this.emitter.emit(
          AppointmentConfirmedEvent.eventName,
          new AppointmentConfirmedEvent(
            tenantId,
            id,
            customerId,
            appointment.start_at,
          ),
        );
        break;
      case AppointmentStatus.COMPLETED:
        this.emitter.emit(
          AppointmentCompletedEvent.eventName,
          new AppointmentCompletedEvent(
            tenantId,
            id,
            customerId,
            appointment.completed_at ?? undefined,
            appointment.end_at ?? undefined,
          ),
        );
        break;
      case AppointmentStatus.NO_SHOW:
        this.emitter.emit(
          AppointmentNoShowEvent.eventName,
          new AppointmentNoShowEvent(tenantId, id, customerId),
        );
        break;
      case AppointmentStatus.IN_PROGRESS:
        this.emitter.emit(
          AppointmentInProgressEvent.eventName,
          new AppointmentInProgressEvent(tenantId, id, customerId),
        );
        break;
      default:
        break;
    }
  }
}

/**
 * The non-sensitive human label an appointment carries into the Activity log:
 * the booked service name(s), never the patient. Returns undefined when the
 * services relation was not loaded, which is correct — a missing label is far
 * better than a wrong or sensitive one.
 */
function appointmentLabel(appointment: Appointment): string | null {
  const names = (appointment.services ?? [])
    .map((row) => row.service?.name)
    .filter((name): name is string => !!name);
  return names.length > 0 ? names.join(', ') : null;
}
