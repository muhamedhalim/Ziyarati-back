import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, EntityManager, In } from 'typeorm';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { AppointmentHistory } from '../../entities/Calendar&Appointments/AppointmentHistory';
import { AppointmentStatusLog } from '../../entities/Calendar&Appointments/AppointmentStatusLog';
import { type BookingTenantSettings } from './appointment-tenant-settings';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { Customer } from '../../entities/CRM/Customer';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { StaffSchedule } from '../../entities/Staff/StaffSchedule';
import { Service, PricingType } from '../../entities/Services/Service';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppointmentStatus } from '../../entities/enums';
import { AppError, ErrorCode, isDeadlockDetected } from '../../common/errors';
import { UsageService } from '../subscription-billing/usage.service';
import { currentPeriodMonth, USAGE_METRIC } from '../entitlements/usage-metric';
import { isEligibleProvider } from '../staff/provider-eligibility';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { OnlinePaymentCapabilityService } from '../payments/online-payment-capability.service';
import { resolveEffectivePrice, sumMoney } from '../services/service-pricing';
import { servicesInUnselectedCategories } from '../services/offerable-service.filter';
import {
  loadBranchPriceRows,
  resolveBranchOffers,
} from '../services/branch-catalog';
import { normalizeCurrencyCode } from '../../common/utils/currency-code.util';
import { recordSaleForCompletedVisit } from '../consultation-sales/consultation-sales.service';
import {
  AppointmentAuditService,
  type AppointmentAuditAction,
} from './appointment-audit.service';
import {
  AppointmentCompletedEvent,
  AppointmentConfirmedEvent,
  AppointmentInProgressEvent,
  AppointmentNoShowEvent,
} from '../../events/appointment.events';
import {
  COLLECTED_PAYMENT_STATUSES_SQL,
  inFlightPaymentWindowMinutes,
} from '../payments/payment-status-sql';
import {
  TERMINAL_STATUSES,
  ALLOWED_TRANSITIONS,
  type PricedService,
  WINDOW_WRITE_MAX_ATTEMPTS,
  appointmentLabel,
} from './appointment.shared';

/**
 * What the booking and lifecycle writes share: the deadlock-retrying window
 * transaction, row locking, reference checks (branch, customer, provider,
 * services), service pricing and currency, the transition rules, history and
 * status-log rows, status events and the post-commit audit.
 *
 * Part of `AppointmentsService`, moved out verbatim (audit P-03): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AppointmentWriteSupport {
  constructor(
    private readonly dataSource: DataSource,
    private readonly usage: UsageService,
    private readonly emitter: EventEmitter2,
    private readonly audit: AppointmentAuditService,
    private readonly branchScope: BranchScopeService,
    private readonly onlinePayments: OnlinePaymentCapabilityService,
    private readonly logger: Logger,
  ) {}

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
  async recordAudit(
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
  async windowWriteTransaction<T>(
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
  async loadForWrite(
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
  async assertBranch(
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

  async assertCustomer(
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
  async assertStaffBookableForAppointments(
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

  async bookedServiceIds(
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
  async assertStaffAtBranch(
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
  async assertServicesInMainCategory(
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

  async loadServices(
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

    return this.resolveBranchPrices(
      manager,
      tenantId,
      branchId,
      services,
      alreadyBooked,
    );
  }

  /**
   * Applies the branch-service rule above and returns each service with the
   * price that governs at `branchId`. Throws when a service is configured for
   * other branches but not this one; one already on the appointment may stay, so
   * unlinking a branch never blocks editing a visit booked before that.
   */
  private async resolveBranchPrices(
    manager: EntityManager,
    tenantId: string,
    branchId: string,
    services: Service[],
    alreadyBooked: ReadonlySet<string>,
  ): Promise<PricedService[]> {
    const ids = services.map((s) => s.id);

    // The branch catalogue rule's TS twin (`services/branch-catalog.ts`), the
    // same rule the catalogue and the assistants read in SQL (audit S-04).
    const offers = resolveBranchOffers(
      await loadBranchPriceRows(manager, tenantId, ids),
      ids,
      branchId,
    );

    const notOffered = services.filter(
      (s) => !offers.get(s.id)?.offered && !alreadyBooked.has(s.id),
    );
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
  async persistServices(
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

  /** Computes end time (from services unless explicit) and the total amount. */
  computeWindowAndTotal(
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
  async resolveBookingCurrency(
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

  async isOnlinePaymentDue(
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
  assertChronological(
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
  async recordSale(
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
  async assertNotPaid(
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

  assertNotTerminal(appointment: Appointment, verb: string): void {
    if (TERMINAL_STATUSES.includes(appointment.status)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `A ${appointment.status} appointment cannot be ${verb}`,
      });
    }
  }

  assertTransition(from: AppointmentStatus, to: AppointmentStatus): void {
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

  async writeStatusLog(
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

  async writeHistory(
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

  emitStatusEvent(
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
  async releaseBookingUnit(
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
}
