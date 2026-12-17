import { Test, TestingModule } from '@nestjs/testing';
import { categorySelectedSql } from '../services/offerable-service.filter';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, In, QueryFailedError } from 'typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';

import { AppointmentsService } from './appointment.service';
import { AppointmentAuditService } from './appointment-audit.service';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { StaffScopeService } from '../../core/staff-scope/staff-scope.service';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { AppointmentHistory } from '../../entities/Calendar&Appointments/AppointmentHistory';
import { AppointmentStatusLog } from '../../entities/Calendar&Appointments/AppointmentStatusLog';
import { AppointmentNote } from '../../entities/Calendar&Appointments/AppointmentNote';
import { AppointmentReschedule } from '../../entities/Calendar&Appointments/AppointmentReschedule';
import { AppointmentCancellation } from '../../entities/Calendar&Appointments/AppointmentCancellation';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { OutboxJob } from '../../entities/Campaigns/OutboxJob';
import { QUEUE, JOB } from '../../queue/queue.constants';
import { AppointmentActionOrigin } from '../../entities/enums';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { Customer } from '../../entities/CRM/Customer';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { StaffSchedule } from '../../entities/Staff/StaffSchedule';
import { Service, PricingType } from '../../entities/Services/Service';
import { AvailabilityService } from '../scheduling/availability.service';
import { UsageService } from '../subscription-billing/usage.service';
import { SubscriptionService } from '../subscription-billing/subscription.service';
import { OnlinePaymentCapabilityService } from '../payments/online-payment-capability.service';
import {
  AppointmentStatus,
  AppointmentPaymentStatus,
} from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { PERMISSION, ROLE } from '../../rbac/rbac.constants';
import {
  createMockRepository,
  createMockEntityManager,
  createMockDataSource,
  MockRepository,
  MockDataSource,
  MockEntityManager,
} from '../../../test/utils/mock-factories';


const TENANT = 'tenant-1';
const USER = 'user-1';

describe('AppointmentsService', () => {
  let service: AppointmentsService;
  let appointments: MockRepository;
  let dataSource: MockDataSource;
  let manager: MockEntityManager;
  let availability: { assertBookable: jest.Mock };
  let usage: {
    assertWithinLimit: jest.Mock;
    increment: jest.Mock;
    incrementIfWithinLimit: jest.Mock;
    release: jest.Mock;
  };
  let subscriptions: { assertBillableActionAllowed: jest.Mock };
  let notesRepo: MockRepository;
  let historyRepo: MockRepository;
  let statusLogsRepo: MockRepository;
  let reschedulesRepo: MockRepository;
  let cancellationsRepo: MockRepository;
  let scheduledNotificationsRepo: MockRepository;
  let appointmentAudit: { record: jest.Mock };
  let staffScope: {
    resolveOwnStaffId: jest.Mock;
    assertMayDriveAppointment: jest.Mock;
  };
  let onlinePayments: { resolve: jest.Mock };
  let branchScopeIsAllowed: jest.Mock;

  /** Full tenant-wide access — the default caller for existing tests. */
  const FULL_ACCESS_CALLER = {
    id: USER,
    permissions: [PERMISSION.APPOINTMENTS_READ],
  };

  /** A fully-hydrated appointment returned by the trailing `findOne` reload. */
  const reloaded = {
    id: 'appt-1',
    status: AppointmentStatus.PENDING_PAYMENT,
    customer: { id: 'cust-1' },
    staff: { id: 'staff-1' },
    branch: { id: 'b1' },
    start_at: new Date('2026-08-01T10:00:00Z'),
  };

  beforeEach(async () => {
    appointments = createMockRepository();
    appointments.findOne.mockResolvedValue(reloaded); // trailing reload default
    manager = createMockEntityManager();
    dataSource = createMockDataSource(manager);
    availability = { assertBookable: jest.fn().mockResolvedValue(undefined) };
    usage = {
      assertWithinLimit: jest.fn().mockResolvedValue(undefined),
      increment: jest.fn().mockResolvedValue(undefined),
      incrementIfWithinLimit: jest
        .fn()
        .mockResolvedValue({ applied: true, used: 0, limit: 100 }),
      release: jest.fn().mockResolvedValue(undefined),
    };
    subscriptions = {
      assertBillableActionAllowed: jest.fn().mockResolvedValue(undefined),
    };
    notesRepo = createMockRepository();
    historyRepo = createMockRepository();
    statusLogsRepo = createMockRepository();
    reschedulesRepo = createMockRepository();
    cancellationsRepo = createMockRepository();
    scheduledNotificationsRepo = createMockRepository();
    appointmentAudit = { record: jest.fn().mockResolvedValue(undefined) };
    // `assertMayDriveAppointment` resolves `false` = the caller is not confined
    // to its own appointments (nurse / receptionist / owner / no principal), so
    // every pre-existing changeStatus assertion below keeps its meaning.
    staffScope = {
      resolveOwnStaffId: jest.fn(),
      assertMayDriveAppointment: jest.fn().mockResolvedValue(false),
    };

    // Not on Tap (the legacy / simulator flow): an online payment can always be
    // taken, so every pre-existing booking assertion below keeps its meaning.
    onlinePayments = {
      resolve: jest.fn().mockResolvedValue({ available: true }),
    };

    branchScopeIsAllowed = jest.fn().mockReturnValue(true);

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        AppointmentsService,
        { provide: getRepositoryToken(Appointment), useValue: appointments },
        { provide: getRepositoryToken(AppointmentNote), useValue: notesRepo },
        {
          provide: getRepositoryToken(AppointmentHistory),
          useValue: historyRepo,
        },
        {
          provide: getRepositoryToken(AppointmentStatusLog),
          useValue: statusLogsRepo,
        },
        {
          provide: getRepositoryToken(AppointmentReschedule),
          useValue: reschedulesRepo,
        },
        {
          provide: getRepositoryToken(AppointmentCancellation),
          useValue: cancellationsRepo,
        },
        {
          provide: getRepositoryToken(ScheduledNotification),
          useValue: scheduledNotificationsRepo,
        },
        { provide: DataSource, useValue: dataSource },
        { provide: AvailabilityService, useValue: availability },
        { provide: UsageService, useValue: usage },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: SubscriptionService, useValue: subscriptions },
        { provide: AppointmentAuditService, useValue: appointmentAudit },
        // Tenant-wide (branchIds: null) — every principal this suite models
        // predates branch scoping, so the service composes exactly the
        // queries it did before, and these assertions keep their meaning.
        {
          provide: BranchScopeService,
          useValue: {
            resolve: jest.fn().mockResolvedValue({ branchIds: null }),
            resolveCurrent: jest.fn().mockResolvedValue({ branchIds: null }),
            isAllowed: (...args: unknown[]) => branchScopeIsAllowed(...args),
            assertBranchAllowed: () => undefined,
            branchFilter: () => undefined,
          },
        },
        { provide: StaffScopeService, useValue: staffScope },
        { provide: OnlinePaymentCapabilityService, useValue: onlinePayments },
      ],
    }).compile();
    service = moduleRef.get(AppointmentsService);
  });

  afterEach(() => jest.clearAllMocks());

  // Convenience: the per-entity stable repos the service obtains via the manager.
  const repo = (entity: unknown) =>
    manager.getRepository(entity) as unknown as MockRepository;

  describe('create', () => {
    const dto = {
      branchId: 'b1',
      customerId: 'c1',
      staffId: 's1',
      serviceIds: ['svc1'],
      startAt: '2026-07-01T10:00:00.000Z',
    } as any;

    const primeValidRefs = () => {
      // One read, not two: `assertBranch` now returns the row so `create` can
      // snapshot `timezone` from it instead of re-reading the same branch.
      repo(Branch).findOne.mockResolvedValue({
        id: 'b1',
        timezone: 'Asia/Riyadh',
      });
      repo(Customer).exists.mockResolvedValue(true);
      // Branch-scoped staff validation loads the profile (it also needs
      // `is_available_for_booking`), where it used to only `exists` on tenant.
      repo(StaffProfile).findOne.mockResolvedValue({
        id: 's1',
        is_available_for_booking: true,
      });
      // No staff_schedules rows anywhere → unconfigured legacy clinic, which
      // "explicit configuration wins" deliberately lets through.
      repo(StaffSchedule).exists.mockResolvedValue(false);
      repo(Service).find.mockResolvedValue([
        { id: 'svc1', duration_minutes: 30, base_price: 100, is_active: true },
      ]);
      repo(Appointment).save.mockImplementation(async (e: any) => ({
        id: 'appt-1',
        ...e,
      }));
    };

    it('books through the availability engine and counts the quota atomically (success)', async () => {
      primeValidRefs();

      const result = await service.create(TENANT, USER, dto);

      // FND-034: the quota check-and-increment is now ONE atomic call, INSIDE
      // the transaction (manager passed through), after availability —
      // replacing the old assertWithinLimit-then-later-increment pair.
      expect(usage.incrementIfWithinLimit).toHaveBeenCalledWith(
        TENANT,
        'APPOINTMENTS',
        1,
        manager,
      );
      // P0 booking remediation: NO `manager`. The availability engine fans out
      // to six sibling services that each check out their own pooled
      // connection; running it inside the write transaction meant a booking
      // needed its transaction's connection PLUS a free one, so N concurrent
      // bookings (N >= pool size) deadlocked. Passing a manager bought no
      // isolation either way — the double-booking guarantee is the
      // `appointments_no_overlap` EXCLUSION constraint at INSERT, not this
      // check. See the comment on `create`.
      // P2 (Phase 6): the branch/staff rows validation just loaded are
      // threaded through as `preloaded*`, so AvailabilityService doesn't
      // re-fetch the identical rows a second time (measured: 4 duplicate
      // statements per booking before this change).
      expect(availability.assertBookable).toHaveBeenCalledWith(
        TENANT,
        'b1',
        's1',
        expect.any(Date),
        expect.any(Date),
        {
          preloadedBranch: { id: 'b1', timezone: 'Asia/Riyadh' },
          preloadedStaff: { id: 's1', is_available_for_booking: true },
          requirePositiveAvailability: false,
        },
      );
      // New bookings start UNPAID / PENDING_PAYMENT (the two axes are independent).
      const created = repo(Appointment).create.mock.calls[0][0];
      expect(created.status).toBe(AppointmentStatus.PENDING_PAYMENT);
      expect(created.payment_status).toBe(AppointmentPaymentStatus.UNPAID);
      expect(result).toBe(reloaded);
    });

    describe('both AI channels book under ONE rule set (website = WhatsApp)', () => {
      const future = new Date(Date.now() + 2 * 86_400_000).toISOString();

      it.each(['PUBLIC_AI', 'WHATSAPP_BOT'])(
        '%s may only book what the shared engine offers (positive availability)',
        async (source) => {
          primeValidRefs();
          // A schedule at THIS branch: the doctor works here.
          repo(StaffSchedule).exists.mockResolvedValue(true);

          await service.create(TENANT, USER, {
            ...dto,
            startAt: future,
            source,
          });

          expect(availability.assertBookable).toHaveBeenCalledWith(
            TENANT,
            'b1',
            's1',
            expect.any(Date),
            expect.any(Date),
            expect.objectContaining({ requirePositiveAvailability: true }),
          );
        },
      );

      it.each(['PUBLIC_AI', 'WHATSAPP_BOT'])(
        '%s refuses a doctor with no schedule at the branch, before availability is even asked',
        async (source) => {
          primeValidRefs(); // no staff_schedules rows anywhere

          await expect(
            service.create(TENANT, USER, { ...dto, startAt: future, source }),
          ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
          expect(availability.assertBookable).not.toHaveBeenCalled();
        },
      );

      it('staff (MANUAL) bookings keep the permissive legacy rules', async () => {
        primeValidRefs();

        await service.create(TENANT, USER, { ...dto, source: 'MANUAL' });

        expect(availability.assertBookable).toHaveBeenCalledWith(
          TENANT,
          'b1',
          's1',
          expect.any(Date),
          expect.any(Date),
          expect.objectContaining({ requirePositiveAvailability: false }),
        );
      });
    });

    describe('requireBookableStaff (dashboard POST /appointments)', () => {
      const medical = {
        id: 's1',
        is_available_for_booking: true,
        is_medical_provider: true,
      };
      const compatibility = (classified: boolean, assigned: boolean) =>
        manager.query.mockImplementation(async (sql: string) =>
          sql.includes('AS classified') ? [{ classified, assigned }] : [],
        );
      /** Only the provider-rule statements; booking issues others too. */
      const providerQueries = () =>
        manager.query.mock.calls.filter((c: unknown[]) =>
          /AS classified|pe_r\.slug/.test(String(c[0])),
        );

      it('books a branch manager or nurse found eligible by the shared rule', async () => {
        primeValidRefs();
        manager.query.mockResolvedValue([{ '?column?': 1 }]);

        await service.create(TENANT, USER, dto, { requireBookableStaff: true });

        expect(manager.query).toHaveBeenCalledWith(
          expect.stringContaining("pe_r.slug IN ('branch_manager', 'nurse')"),
          ['s1', TENANT],
        );
        expect(repo(Appointment).save).toHaveBeenCalled();
      });

      it('rejects a receptionist (or any other role) BEFORE availability, quota or insert', async () => {
        primeValidRefs();
        manager.query.mockResolvedValue([]);

        await expect(
          service.create(TENANT, USER, dto, { requireBookableStaff: true }),
        ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });

        expect(availability.assertBookable).not.toHaveBeenCalled();
        expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
        expect(repo(Appointment).save).not.toHaveBeenCalled();
      });

      it('books a compatible medical provider with the compatibility check only', async () => {
        primeValidRefs();
        repo(StaffProfile).findOne.mockResolvedValue(medical);
        compatibility(true, true);

        await service.create(TENANT, USER, dto, { requireBookableStaff: true });

        expect(providerQueries()).toEqual([
          [expect.stringContaining('AS classified'), ['s1', TENANT, ['svc1']]],
        ]);
        expect(repo(Appointment).save).toHaveBeenCalled();
      });

      it.each([
        [false, true, 'CLASSIFICATION_MISMATCH'],
        [true, false, 'SERVICE_NOT_ASSIGNED'],
        [false, false, 'CLASSIFICATION_MISMATCH'],
      ])(
        'refuses an incompatible medical provider from ANY caller (%s, %s)',
        async (classified, assigned, reason) => {
          primeValidRefs();
          repo(StaffProfile).findOne.mockResolvedValue(medical);
          compatibility(classified, assigned);

          await expect(service.create(TENANT, USER, dto)).rejects.toMatchObject(
            {
              code: ErrorCode.PROVIDER_NOT_COMPATIBLE,
              publicContext: { reason, staffId: 's1' },
            },
          );
          expect(availability.assertBookable).not.toHaveBeenCalled();
          expect(repo(Appointment).save).not.toHaveBeenCalled();
        },
      );

      it('is opt-in: assistant/waitlist/import callers skip the role check entirely', async () => {
        primeValidRefs();

        await service.create(TENANT, USER, dto);

        expect(providerQueries()).toEqual([]);
        expect(repo(Appointment).save).toHaveBeenCalled();
      });
    });

    it('[M-9] confirms an insured booking instead of stranding it in PENDING_PAYMENT', async () => {
      primeValidRefs();

      await service.create(TENANT, USER, { ...dto, hasInsurance: true });

      const created = repo(Appointment).create.mock.calls[0][0];
      // The two axes now agree. An insured booking is never charged online, and
      // the ONLY automatic route to CONFIRMED is a verified payment event — so
      // leaving it PENDING_PAYMENT (the previous behaviour, asserted here) meant
      // waiting forever for a payment that could never arrive, until a staff
      // member advanced it by hand.
      expect(created.status).toBe(AppointmentStatus.CONFIRMED);
      // Insurance still never implies PAID.
      expect(created.payment_status).toBe(AppointmentPaymentStatus.INSURANCE);
    });

    it('keeps the existing UNPAID default when hasInsurance is false/omitted', async () => {
      primeValidRefs();

      await service.create(TENANT, USER, { ...dto, hasInsurance: false });

      const created = repo(Appointment).create.mock.calls[0][0];
      expect(created.payment_status).toBe(AppointmentPaymentStatus.UNPAID);
      expect(created.status).toBe(AppointmentStatus.PENDING_PAYMENT);
    });

    it('[M-9] confirms when the clinic does not collect online payment at all', async () => {
      primeValidRefs();
      manager.query.mockImplementation(async (sql: string) =>
        sql.includes('tenant_settings') ? [{ payment_required: false }] : [],
      );

      await service.create(TENANT, USER, dto);

      const created = repo(Appointment).create.mock.calls[0][0];
      expect(created.status).toBe(AppointmentStatus.CONFIRMED);
      expect(created.payment_status).toBe(AppointmentPaymentStatus.UNPAID);
    });

    describe('server-set booking currency (spec 018, T6 / FR-004b)', () => {
      const clinicIs = (currency: string | null) =>
        manager.query.mockImplementation(async (sql: string) =>
          sql.includes('tenant_settings')
            ? [{ payment_required: true, currency }]
            : [],
        );

      it('stores the clinic currency and ignores a different client-sent currency (USD in a SAR clinic → SAR)', async () => {
        primeValidRefs();
        clinicIs('SAR');
        const warn = jest
          .spyOn((service as any).logger, 'warn')
          .mockImplementation(() => undefined);

        await service.create(TENANT, USER, { ...dto, currency: 'USD' });

        expect(repo(Appointment).create.mock.calls[0][0].currency).toBe('SAR');
        // The mismatch is logged (so callers can be found), without patient data.
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain('[booking-currency]');
        expect(String(warn.mock.calls[0][0])).toContain('requested=USD');
        expect(String(warn.mock.calls[0][0])).not.toMatch(/customer|c1|phone/i);
      });

      it('a matching client currency (any case) is accepted silently', async () => {
        primeValidRefs();
        clinicIs('SAR');
        const warn = jest
          .spyOn((service as any).logger, 'warn')
          .mockImplementation(() => undefined);

        await service.create(TENANT, USER, { ...dto, currency: 'sar' });

        expect(repo(Appointment).create.mock.calls[0][0].currency).toBe('SAR');
        expect(warn).not.toHaveBeenCalled();
      });

      it('no client currency → the clinic currency, with no warning', async () => {
        primeValidRefs();
        clinicIs('AED');
        const warn = jest
          .spyOn((service as any).logger, 'warn')
          .mockImplementation(() => undefined);

        await service.create(TENANT, USER, dto);

        expect(repo(Appointment).create.mock.calls[0][0].currency).toBe('AED');
        expect(warn).not.toHaveBeenCalled();
      });

      it('a clinic with no currency setting falls back to SAR (existing default), never the client value', async () => {
        primeValidRefs();
        clinicIs(null);

        await service.create(TENANT, USER, { ...dto, currency: 'EUR' });

        expect(repo(Appointment).create.mock.calls[0][0].currency).toBe('SAR');
      });

      it('normalises a padded / lower-case clinic currency to the 3-letter code', async () => {
        primeValidRefs();
        clinicIs(' aed ');

        await service.create(TENANT, USER, dto);

        expect(repo(Appointment).create.mock.calls[0][0].currency).toBe('AED');
      });

      // Regression: `tenant_settings.currency` is an unbounded varchar while
      // `appointments.currency` is varchar(3). A malformed clinic value reached the
      // INSERT (SQLSTATE 22001) and surfaced as a 500 DATABASE_ERROR.
      it.each(['Saudi Riyal', 'SARX', 'S4R', 'SA', 'ريال'])(
        'a malformed clinic currency (%s) is refused with a 422 BEFORE any write or quota reservation',
        async (bad) => {
          primeValidRefs();
          clinicIs(bad);
          jest
            .spyOn((service as any).logger, 'error')
            .mockImplementation(() => undefined);

          await expect(
            service.create(TENANT, USER, dto),
          ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });

          expect(repo(Appointment).create).not.toHaveBeenCalled();
          expect(repo(Appointment).save).not.toHaveBeenCalled();
          expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
        },
      );
    });

    it('[M-9] confirms a zero-total booking (nothing to collect)', async () => {
      primeValidRefs();
      repo(Service).find.mockResolvedValue([
        { id: 'svc1', duration_minutes: 30, base_price: 0, is_active: true },
      ]);

      await service.create(TENANT, USER, dto);

      expect(repo(Appointment).create.mock.calls[0][0].status).toBe(
        AppointmentStatus.CONFIRMED,
      );
    });

    it('[Tap P4] confirms (pay at the clinic) when the clinic wants online payment but cannot take one', async () => {
      primeValidRefs();
      onlinePayments.resolve.mockResolvedValue({
        available: false,
        reason: 'CLINIC_NOT_ONBOARDED',
      });

      await service.create(TENANT, USER, dto);

      const created = repo(Appointment).create.mock.calls[0][0];
      // No PENDING_PAYMENT booking that nothing can ever pay: the two axes agree.
      expect(created.status).toBe(AppointmentStatus.CONFIRMED);
      expect(created.payment_status).toBe(AppointmentPaymentStatus.UNPAID);
      expect(onlinePayments.resolve).toHaveBeenCalledWith(TENANT, manager);
    });

    it('[Tap P4] stays PENDING_PAYMENT when the clinic can take the payment', async () => {
      primeValidRefs();
      onlinePayments.resolve.mockResolvedValue({
        available: true,
        settlementMerchantId: 'merchant_abc',
      });

      await service.create(TENANT, USER, dto);

      expect(repo(Appointment).create.mock.calls[0][0].status).toBe(
        AppointmentStatus.PENDING_PAYMENT,
      );
    });

    it('[Tap P4] does not even ask about capability when nothing is payable online (insured / not required)', async () => {
      primeValidRefs();
      manager.query.mockImplementation(async (sql: string) =>
        sql.includes('tenant_settings') ? [{ payment_required: false }] : [],
      );

      await service.create(TENANT, USER, dto);
      await service.create(TENANT, USER, { ...dto, hasInsurance: true });

      expect(onlinePayments.resolve).not.toHaveBeenCalled();
    });

    it('[F-5] prices the booking from service_prices at THIS branch, not base_price', async () => {
      primeValidRefs();
      manager.query.mockImplementation(async (sql: string) =>
        sql.includes('service_prices')
          ? [{ serviceId: 'svc1', branchId: 'b1', price: '250' }]
          : [],
      );

      await service.create(TENANT, USER, dto);

      // 250 (branch price), NOT 100 (clinic-wide base_price).
      expect(repo(Appointment).create.mock.calls[0][0].total_amount).toBe(250);
      expect(repo(AppointmentServiceEntity).create.mock.calls[0][0].price).toBe(
        250,
      );
    });

    it('[F-5] rejects a service configured for OTHER branches but not this one', async () => {
      primeValidRefs();
      manager.query.mockImplementation(async (sql: string) =>
        sql.includes('service_prices')
          ? [{ serviceId: 'svc1', branchId: 'some-other-branch', price: '250' }]
          : [],
      );

      await expect(service.create(TENANT, USER, dto)).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });

    it('[F-4] rejects a doctor who has schedules elsewhere but none at this branch', async () => {
      primeValidRefs();
      // Not at branch b1, but scheduled somewhere → explicit config says no.
      repo(StaffSchedule)
        .exists.mockResolvedValueOnce(false) // at b1?
        .mockResolvedValueOnce(true); // anywhere?

      await expect(service.create(TENANT, USER, dto)).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    });

    it('[F-4] allows a doctor scheduled AT the branch', async () => {
      primeValidRefs();
      repo(StaffSchedule).exists.mockResolvedValueOnce(true);

      await expect(service.create(TENANT, USER, dto)).resolves.toBe(reloaded);
    });

    // FND-034: the quota check now runs INSIDE the transaction (after
    // availability, so only a genuine quota exhaustion reaches it) — a
    // rejection there rolls the transaction back, so nothing is created.
    it('rejects when the plan appointment quota is exceeded (transaction rolls back)', async () => {
      primeValidRefs();
      usage.incrementIfWithinLimit.mockResolvedValueOnce({
        applied: false,
        used: 10,
        limit: 10,
      });
      await expect(service.create(TENANT, USER, dto)).rejects.toMatchObject({
        code: ErrorCode.USAGE_LIMIT_EXCEEDED,
      });
      expect(repo(Appointment).save).not.toHaveBeenCalled();
    });

    // FND-031/T082 — repeated at this shared seam so a queued/worker call is
    // covered too, not just the HTTP path (SubscriptionAccessGuard).
    it('refuses to create once grace-expired (before any work)', async () => {
      subscriptions.assertBillableActionAllowed.mockRejectedValueOnce(
        Object.assign(new Error('grace expired'), {
          code: ErrorCode.SUBSCRIPTION_GRACE_EXPIRED,
        }),
      );
      await expect(service.create(TENANT, USER, dto)).rejects.toMatchObject({
        code: ErrorCode.SUBSCRIPTION_GRACE_EXPIRED,
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('rejects a branch that does not belong to the tenant', async () => {
      repo(Branch).findOne.mockResolvedValue(null);
      await expect(service.create(TENANT, USER, dto)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      // ...and never opens a transaction to find that out.
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('rejects when one or more services are missing/inactive', async () => {
      repo(Branch).findOne.mockResolvedValue({ id: 'b1', timezone: 'UTC' });
      repo(Customer).exists.mockResolvedValue(true);
      repo(StaffProfile).exists.mockResolvedValue(true);
      repo(Service).find.mockResolvedValue([]); // none found for the requested id
      await expect(service.create(TENANT, USER, dto)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    });

    it('propagates an availability conflict from the engine', async () => {
      primeValidRefs();
      availability.assertBookable.mockRejectedValueOnce(
        Object.assign(new Error('conflict'), { code: ErrorCode.CONFLICT }),
      );
      await expect(service.create(TENANT, USER, dto)).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
      // Availability is checked BEFORE the quota gate — a conflict never reaches it.
      expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
      // ...and, since the P0 remediation, before any transaction is opened at
      // all, so a refused booking never occupies a pooled connection.
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    /**
     * P0 booking remediation — the transaction boundary itself is the
     * behaviour under test, so it gets its own guard rather than living only
     * as a comment.
     *
     * The defect: `AvailabilityService.evaluate` fans out to six sibling
     * services, each holding its own `@InjectRepository` handle and therefore
     * checking out its own pooled connection. Running that inside the write
     * transaction meant one booking needed its transaction's connection PLUS a
     * free one — measured with `DB_POOL_MAX=1`, a single uncontended booking
     * failed with "timeout exceeded when trying to connect", and N concurrent
     * bookings deadlocked whenever N reached the pool size.
     *
     * The rule this pins: NOTHING that reads may run inside the transaction.
     * The transaction opens only after every validation has passed, and
     * contains only the quota admission and this booking's own writes.
     */
    it('P0: opens the transaction only after validation, and holds no reads inside it', async () => {
      primeValidRefs();

      const order: string[] = [];
      availability.assertBookable.mockImplementationOnce(async () => {
        order.push('availability');
      });
      dataSource.transaction.mockImplementationOnce(async (cb: any) => {
        order.push('transaction-open');
        return cb(manager);
      });

      await service.create(TENANT, USER, dto);

      // Every read resolved before a connection was ever pinned to a txn.
      expect(order).toEqual(['availability', 'transaction-open']);
      // The quota admission and the four inserts are what remains inside.
      expect(usage.incrementIfWithinLimit).toHaveBeenCalledWith(
        TENANT,
        'APPOINTMENTS',
        1,
        manager,
      );
      expect(repo(Appointment).save).toHaveBeenCalled();
    });

    /**
     * The branch row is read ONCE. It used to be read twice — `exists` for the
     * tenant/active check, then a second `findOne` purely to snapshot
     * `timezone` — on the same predicate, inside the transaction.
     */
    it('P0: reads the branch once and snapshots its timezone from that row', async () => {
      primeValidRefs();

      await service.create(TENANT, USER, dto);

      expect(repo(Branch).findOne).toHaveBeenCalledTimes(1);
      expect(repo(Appointment).create.mock.calls[0][0].booked_timezone).toBe(
        'Asia/Riyadh',
      );
    });

    // FND-012 — a VARIABLE-priced service currently books silently at price 0
    // (`base_price ?? 0` in computeWindowAndTotal/persistServices — a
    // VARIABLE service's base_price is null by design, "determined at time
    // of service").
    it('refuses to book a VARIABLE-priced service (no booking-time pricing mechanism exists)', async () => {
      primeValidRefs();
      repo(Service).find.mockResolvedValue([
        {
          id: 'svc1',
          duration_minutes: 30,
          base_price: null,
          pricing_type: PricingType.VARIABLE,
          is_active: true,
        },
      ]);

      await expect(service.create(TENANT, USER, dto)).rejects.toMatchObject({
        code: ErrorCode.VARIABLE_PRICING_UNSUPPORTED,
      });
      expect(repo(Appointment).save).not.toHaveBeenCalled();
    });

    describe('mainCategoryId guard (booking form category → service)', () => {
      const fixed = {
        id: 'svc1',
        duration_minutes: 30,
        base_price: 100,
        pricing_type: PricingType.FIXED,
        is_active: true,
      };
      const MAIN = '11111111-1111-4111-8111-111111111111';
      // The main-category guard's own query (the D5 category-state read also
      // joins service_categories, so match on what only this one says).
      const categorySql = (sql: string) =>
        sql.includes('c.id = $3 OR c."parentId" = $3');

      it('refuses a service outside the chosen main category and books nothing', async () => {
        primeValidRefs();
        repo(Service).find.mockResolvedValue([fixed]);
        manager.query.mockImplementation(async (sql: string) =>
          categorySql(sql) ? [] : [],
        );

        await expect(
          service.create(TENANT, USER, { ...dto, mainCategoryId: MAIN }),
        ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
        expect(repo(Appointment).save).not.toHaveBeenCalled();
      });

      it('books when every service sits under the chosen main category', async () => {
        primeValidRefs();
        repo(Service).find.mockResolvedValue([fixed]);
        manager.query.mockImplementation(async (sql: string) =>
          categorySql(sql) ? [{ id: 'svc1' }] : [],
        );

        await expect(
          service.create(TENANT, USER, { ...dto, mainCategoryId: MAIN }),
        ).resolves.toBeDefined();
      });

      it('skips the check entirely when no mainCategoryId is sent (AI / WhatsApp / API callers)', async () => {
        primeValidRefs();
        repo(Service).find.mockResolvedValue([fixed]);

        await service.create(TENANT, USER, dto);

        const sqls = manager.query.mock.calls.map((c: unknown[]) => String(c[0]));
        expect(sqls.some(categorySql)).toBe(false);
      });
    });

    // Owner decision D5: a service whose category the clinic switched off is
    // refused on the write, for every caller of `create`.
    describe('switched-off category (D5)', () => {
      const fixed = {
        id: 'svc1',
        duration_minutes: 30,
        base_price: 100,
        pricing_type: PricingType.FIXED,
        is_active: true,
      };
      const stateSql = (sql: string) =>
        sql.includes('service_categories') && sql.includes('NOT (');

      it('refuses the booking and saves nothing', async () => {
        primeValidRefs();
        repo(Service).find.mockResolvedValue([fixed]);
        manager.query.mockImplementation(async (sql: string) =>
          stateSql(sql) ? [{ service_id: 'svc1' }] : [],
        );

        await expect(service.create(TENANT, USER, dto)).rejects.toMatchObject(
          {
            code: ErrorCode.SERVICE_CATEGORY_DISABLED,
            publicContext: { serviceIds: ['svc1'] },
          },
        );
        expect(repo(Appointment).save).not.toHaveBeenCalled();
      });

      it('checks with the clinic id and the same selected-category rule the catalog reads', async () => {
        primeValidRefs();
        repo(Service).find.mockResolvedValue([fixed]);

        await service.create(TENANT, USER, dto);

        const call = manager.query.mock.calls.find((c: unknown[]) =>
          stateSql(String(c[0])),
        );
        expect(call).toBeDefined();
        expect(String(call![0])).toContain(categorySelectedSql('c', 'p'));
        expect(call![1]).toEqual([TENANT, ['svc1']]);
      });

      it('ignores ids the query returns that were not asked for', async () => {
        primeValidRefs();
        repo(Service).find.mockResolvedValue([fixed]);
        manager.query.mockImplementation(async (sql: string) =>
          stateSql(sql) ? [{ service_id: 'other' }, { '?column?': 1 }] : [],
        );

        await expect(service.create(TENANT, USER, dto)).resolves.toBeDefined();
      });
    });

    it('still books normally when every service is FIXED-priced (regression guard)', async () => {
      primeValidRefs();
      repo(Service).find.mockResolvedValue([
        {
          id: 'svc1',
          duration_minutes: 30,
          base_price: 100,
          pricing_type: PricingType.FIXED,
          is_active: true,
        },
      ]);

      await expect(service.create(TENANT, USER, dto)).resolves.toBeDefined();
    });

    // P1.5 (MS-007) — the outbox write is the actual durability fix; prove it
    // lands on the SAME manager as the appointment insert, not a fresh
    // connection, and that a rolled-back booking never leaves a stray job.
    it('[P1.5] writes a reminders.schedule outbox row on the SAME transaction manager as the appointment', async () => {
      primeValidRefs();

      await service.create(TENANT, USER, dto);

      expect(manager.create).toHaveBeenCalledWith(
        OutboxJob,
        expect.objectContaining({
          queue: QUEUE.NOTIFICATIONS,
          job_name: JOB.REMINDERS_SCHEDULE,
          dedupe_key: 'reminders-schedule-appt-1',
          payload: { tenantId: TENANT, appointmentId: 'appt-1' },
        }),
      );
      expect(manager.save).toHaveBeenCalledWith(
        expect.objectContaining({ job_name: JOB.REMINDERS_SCHEDULE }),
      );
    });

    it('[P1.5] never writes the outbox row when the transaction rolls back (quota exceeded)', async () => {
      primeValidRefs();
      usage.incrementIfWithinLimit.mockResolvedValueOnce({
        applied: false,
        used: 10,
        limit: 10,
      });

      await expect(service.create(TENANT, USER, dto)).rejects.toMatchObject({
        code: ErrorCode.USAGE_LIMIT_EXCEEDED,
      });

      expect(manager.create).not.toHaveBeenCalledWith(
        OutboxJob,
        expect.anything(),
      );
    });
  });

  describe('changeStatus (state machine)', () => {
    const loadAppointment = (status: AppointmentStatus) =>
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        tenant: { id: TENANT },
        status,
        branch: { id: 'b1' },
        staff: { id: 's1' },
      });

    it('allows a legal transition (CONFIRMED → IN_PROGRESS)', async () => {
      loadAppointment(AppointmentStatus.CONFIRMED);
      await service.changeStatus(TENANT, USER, 'appt-1', {
        status: AppointmentStatus.IN_PROGRESS,
      } as any);
      expect(repo(Appointment).save).toHaveBeenCalled();
    });

    it('starting a consultation records NO sale and touches no payment — a sale exists only after an explicit "Mark as paid"', async () => {
      loadAppointment(AppointmentStatus.CONFIRMED);
      await service.changeStatus(TENANT, USER, 'appt-1', {
        status: AppointmentStatus.IN_PROGRESS,
      } as any);
      const sql = ((manager as any).query?.mock?.calls ?? []).map((c: unknown[]) =>
        String(c[0]),
      );
      expect(sql.filter((q: string) => /consultation_sales|payments/i.test(q))).toEqual([]);
    });

    it('starting the consultation from the appointment page ends the queue wait in the same transaction', async () => {
      loadAppointment(AppointmentStatus.CONFIRMED);
      await service.changeStatus(TENANT, USER, 'appt-1', {
        status: AppointmentStatus.IN_PROGRESS,
      } as any);
      const calls = ((manager as any).query.mock.calls ?? []) as unknown[][];
      const start = calls.find((c) =>
        /UPDATE "queue_entries"[\s\S]*IN_CONSULTATION[\s\S]*started_at/.test(
          String(c[0]),
        ),
      );
      expect(start).toBeDefined();
      expect(start?.[1]).toEqual([TENANT, 'appt-1']);
    });

    it('no other transition starts a queue entry (only IN_PROGRESS ends the wait)', async () => {
      loadAppointment(AppointmentStatus.CONFIRMED);
      await service.changeStatus(TENANT, USER, 'appt-1', {
        status: AppointmentStatus.NO_SHOW,
      } as any);
      const sql = ((manager as any).query.mock.calls ?? []).map(
        (c: unknown[]) => String(c[0]),
      );
      expect(sql.filter((q: string) => /IN_CONSULTATION/.test(q))).toEqual([]);
    });

    it('routes CANCELLED to the dedicated endpoint (BAD_REQUEST)', async () => {
      await expect(
        service.changeStatus(TENANT, USER, 'appt-1', {
          status: AppointmentStatus.CANCELLED,
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
    });

    it('rejects an illegal transition (CONFIRMED → PENDING_PAYMENT)', async () => {
      loadAppointment(AppointmentStatus.CONFIRMED);
      await expect(
        service.changeStatus(TENANT, USER, 'appt-1', {
          status: AppointmentStatus.PENDING_PAYMENT,
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    });

    it('rejects a no-op transition to the same status (BAD_REQUEST)', async () => {
      loadAppointment(AppointmentStatus.CONFIRMED);
      await expect(
        service.changeStatus(TENANT, USER, 'appt-1', {
          status: AppointmentStatus.CONFIRMED,
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
    });

    // A provider (doctor) drives only their OWN appointments, and only the
    // clinical lifecycle. The ownership decision itself lives in
    // StaffScopeService.assertMayDriveAppointment (its own spec); here we prove
    // changeStatus asks it, with the appointment's CURRENT staff, and obeys it.
    describe('own-staff confinement (doctor)', () => {
      it("asks the shared gate with the appointment's CURRENT assigned staff id, inside the request tenant", async () => {
        loadAppointment(AppointmentStatus.CONFIRMED);
        await service.changeStatus(TENANT, USER, 'appt-1', {
          status: AppointmentStatus.IN_PROGRESS,
        } as any);
        expect(staffScope.assertMayDriveAppointment).toHaveBeenCalledWith(
          TENANT,
          's1',
        );
      });

      it("refuses another provider's appointment with the gate's NOT_FOUND — nothing is saved, logged or emitted", async () => {
        loadAppointment(AppointmentStatus.CONFIRMED);
        staffScope.assertMayDriveAppointment.mockRejectedValueOnce(
          Object.assign(new Error('Appointment not found'), {
            code: ErrorCode.NOT_FOUND,
          }),
        );

        await expect(
          service.changeStatus(TENANT, USER, 'appt-1', {
            status: AppointmentStatus.IN_PROGRESS,
          } as any),
        ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

        expect(repo(Appointment).save).not.toHaveBeenCalled();
        expect(repo(AppointmentStatusLog).save).not.toHaveBeenCalled();
        expect(appointmentAudit.record).not.toHaveBeenCalled();
      });

      it.each([
        [AppointmentStatus.CONFIRMED, AppointmentStatus.IN_PROGRESS],
        [AppointmentStatus.IN_PROGRESS, AppointmentStatus.COMPLETED],
        [AppointmentStatus.CONFIRMED, AppointmentStatus.NO_SHOW],
      ])(
        'a confined provider may drive %s → %s (the clinical lifecycle)',
        async (from, to) => {
          staffScope.assertMayDriveAppointment.mockResolvedValueOnce(true);
          loadAppointment(from);

          await service.changeStatus(TENANT, USER, 'appt-1', {
            status: to,
          } as any);

          expect(repo(Appointment).save).toHaveBeenCalled();
        },
      );

      it('a confined provider may NOT manually CONFIRM a PENDING_PAYMENT booking (403) — changeStatus never touches payment_status, so this would bypass payment', async () => {
        staffScope.assertMayDriveAppointment.mockResolvedValueOnce(true);
        loadAppointment(AppointmentStatus.PENDING_PAYMENT);

        await expect(
          service.changeStatus(TENANT, USER, 'appt-1', {
            status: AppointmentStatus.CONFIRMED,
          } as any),
        ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
        expect(repo(Appointment).save).not.toHaveBeenCalled();
      });

      it('a confined provider may not set RESCHEDULED or PENDING_PAYMENT either (403, not the machine’s 409)', async () => {
        for (const status of [
          AppointmentStatus.RESCHEDULED,
          AppointmentStatus.PENDING_PAYMENT,
        ]) {
          staffScope.assertMayDriveAppointment.mockResolvedValueOnce(true);
          loadAppointment(AppointmentStatus.CONFIRMED);
          await expect(
            service.changeStatus(TENANT, USER, 'appt-1', { status } as any),
          ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
        }
      });

      it('an UNCONFINED caller (nurse, receptionist, owner, a worker with no principal) keeps every legal transition, including manual CONFIRMED — unchanged behaviour', async () => {
        staffScope.assertMayDriveAppointment.mockResolvedValueOnce(false);
        loadAppointment(AppointmentStatus.PENDING_PAYMENT);

        await service.changeStatus(TENANT, USER, 'appt-1', {
          status: AppointmentStatus.CONFIRMED,
        } as any);

        expect(repo(Appointment).save).toHaveBeenCalled();
      });

      it('CANCELLED is still routed to the dedicated endpoint BEFORE any lookup, for everyone', async () => {
        await expect(
          service.changeStatus(TENANT, USER, 'appt-1', {
            status: AppointmentStatus.CANCELLED,
          } as any),
        ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
        expect(staffScope.assertMayDriveAppointment).not.toHaveBeenCalled();
      });
    });
  });

  describe('setFollowUp (rule 4 date)', () => {
    const inDays = (n: number) =>
      new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

    const load = (
      status: AppointmentStatus,
      over: Record<string, unknown> = {},
    ) =>
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        tenant: { id: TENANT },
        status,
        branch: { id: 'b1', timezone: 'UTC' },
        staff: { id: 's1' },
        start_at: new Date('2026-08-01T10:00:00Z'),
        ...over,
      });

    it('stores the date, who set it and when — scoped to the request tenant', async () => {
      load(AppointmentStatus.COMPLETED);
      const due = inDays(30);
      const out = await service.setFollowUp(TENANT, USER, 'appt-1', due);

      expect(repo(Appointment).update).toHaveBeenCalledWith(
        { id: 'appt-1', tenant: { id: TENANT } },
        expect.objectContaining({
          follow_up_due_on: due,
          follow_up_set_by: { id: USER },
          follow_up_set_at: expect.any(Date),
        }),
      );
      expect(out).toMatchObject({ id: 'appt-1', followUpDueOn: due });
    });

    it('audits the date change with the previous value, and nothing else', async () => {
      load(AppointmentStatus.COMPLETED, { follow_up_due_on: inDays(10) });
      const due = inDays(40);
      await service.setFollowUp(TENANT, USER, 'appt-1', due);
      expect(appointmentAudit.record).toHaveBeenCalledWith(
        'appointment.follow_up_set',
        TENANT,
        'appt-1',
        expect.objectContaining({ followUpDueOn: due }),
        expect.objectContaining({
          actorUserId: USER,
          before: { followUpDueOn: inDays(10) },
        }),
      );
    });

    it('clears the date, and who/when with it', async () => {
      load(AppointmentStatus.COMPLETED, { follow_up_due_on: inDays(10) });
      const out = await service.setFollowUp(TENANT, USER, 'appt-1', null);
      expect(repo(Appointment).update).toHaveBeenCalledWith(expect.anything(), {
        follow_up_due_on: null,
        follow_up_set_by: null,
        follow_up_set_at: null,
      });
      expect(out.followUpDueOn).toBeNull();
    });

    it.each([
      AppointmentStatus.CONFIRMED,
      AppointmentStatus.PENDING_PAYMENT,
      AppointmentStatus.CANCELLED,
      AppointmentStatus.NO_SHOW,
    ])(
      'refuses a %s appointment (409) — only a completed visit can carry one',
      async (status) => {
        load(status);
        await expect(
          service.setFollowUp(TENANT, USER, 'appt-1', inDays(5)),
        ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
        expect(repo(Appointment).update).not.toHaveBeenCalled();
        expect(appointmentAudit.record).not.toHaveBeenCalled();
      },
    );

    it('asks the own-staff gate first, so a confined provider cannot reach another provider’s patient', async () => {
      load(AppointmentStatus.COMPLETED);
      staffScope.assertMayDriveAppointment.mockRejectedValueOnce(
        Object.assign(new Error('Appointment not found'), {
          code: ErrorCode.NOT_FOUND,
        }),
      );
      await expect(
        service.setFollowUp(TENANT, USER, 'appt-1', inDays(5)),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(staffScope.assertMayDriveAppointment).toHaveBeenCalledWith(
        TENANT,
        's1',
      );
      expect(repo(Appointment).update).not.toHaveBeenCalled();
    });

    it('rejects a past, impossible or far-future date (400) before writing', async () => {
      for (const bad of [inDays(-3), '2026-02-31', inDays(5000)]) {
        load(AppointmentStatus.COMPLETED);
        await expect(
          service.setFollowUp(TENANT, USER, 'appt-1', bad),
        ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
      }
      expect(repo(Appointment).update).not.toHaveBeenCalled();
    });

    it('a missing appointment is a 404', async () => {
      repo(Appointment).findOne.mockResolvedValueOnce(null);
      await expect(
        service.setFollowUp(TENANT, USER, 'nope', inDays(5)),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });
  });

  describe('applyPaymentOutcome (verified-payment bridge)', () => {
    const booked = () => ({
      id: 'appt-1',
      status: AppointmentStatus.PENDING_PAYMENT,
      payment_status: AppointmentPaymentStatus.UNPAID,
      customer: { id: 'cust-1' },
      staff: { id: 'staff-1' },
      branch: { id: 'b1' },
    });

    it('confirms a PENDING_PAYMENT booking on a verified paid outcome', async () => {
      const appt: any = booked();
      repo(Appointment).findOne.mockResolvedValueOnce(appt);
      await service.applyPaymentOutcome(TENANT, 'appt-1', 'paid');
      expect(appt.status).toBe(AppointmentStatus.CONFIRMED);
      expect(appt.payment_status).toBe(AppointmentPaymentStatus.PAID);
      expect(repo(Appointment).save).toHaveBeenCalledWith(appt);
    });

    it('writes NO non-uuid actor into the uuid columns — a payment-driven confirmation has no staff actor (regression: the literal "system:payment" made Postgres reject the whole transaction, so a paid booking was never confirmed)', async () => {
      const UUID =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const appt: any = booked();
      repo(Appointment).findOne.mockResolvedValueOnce(appt);

      await service.applyPaymentOutcome(TENANT, 'appt-1', 'paid');

      const log = repo(AppointmentStatusLog).create.mock.calls[0][0];
      const hist = repo(AppointmentHistory).create.mock.calls[0][0];
      // NULL / absent — never a descriptive placeholder in a uuid column
      for (const actor of [log.triggered_by, hist.changed_by]) {
        expect(actor === undefined || UUID.test(actor)).toBe(true);
      }
      expect(log.triggered_by).toBeUndefined();
      expect(hist.changed_by).toBeUndefined();
      // attribution lives in the note instead
      expect(hist.note).toBe('Confirmed by verified payment');
      expect(hist).toMatchObject({
        old_status: AppointmentStatus.PENDING_PAYMENT,
        new_status: AppointmentStatus.CONFIRMED,
      });
    });

    it('is idempotent: an outcome already reflected is a no-op', async () => {
      const appt: any = {
        ...booked(),
        status: AppointmentStatus.CONFIRMED,
        payment_status: AppointmentPaymentStatus.PAID,
      };
      repo(Appointment).findOne.mockResolvedValueOnce(appt);
      await service.applyPaymentOutcome(TENANT, 'appt-1', 'paid');
      expect(repo(Appointment).save).not.toHaveBeenCalled();
    });

    it('D-2: a late payment on a CANCELLED booking neither revives it NOR marks it paid — it reports booking_closed so a person is told', async () => {
      const appt: any = { ...booked(), status: AppointmentStatus.CANCELLED };
      repo(Appointment).findOne.mockResolvedValueOnce(appt);
      const res = await service.applyPaymentOutcome(TENANT, 'appt-1', 'paid');
      expect(res).toBe('booking_closed');
      expect(appt.status).toBe(AppointmentStatus.CANCELLED);
      expect(appt.payment_status).toBe(AppointmentPaymentStatus.UNPAID);
      expect(repo(Appointment).save).not.toHaveBeenCalled();
    });

    it('a normal paid outcome still reports applied', async () => {
      repo(Appointment).findOne.mockResolvedValueOnce(booked());
      expect(await service.applyPaymentOutcome(TENANT, 'appt-1', 'paid')).toBe(
        'applied',
      );
    });

    it('reflects a refund on the payment axis without touching scheduling', async () => {
      const appt: any = {
        ...booked(),
        status: AppointmentStatus.CONFIRMED,
        payment_status: AppointmentPaymentStatus.PAID,
      };
      repo(Appointment).findOne.mockResolvedValueOnce(appt);
      await service.applyPaymentOutcome(TENANT, 'appt-1', 'partially_refunded');
      expect(appt.status).toBe(AppointmentStatus.CONFIRMED);
      expect(appt.payment_status).toBe(
        AppointmentPaymentStatus.PARTIALLY_REFUNDED,
      );
    });
  });

  describe('expireUnpaidBookings (decision D-2)', () => {
    const pending = (over: Record<string, unknown> = {}) => ({
      id: 'appt-1',
      status: AppointmentStatus.PENDING_PAYMENT,
      payment_status: AppointmentPaymentStatus.UNPAID,
      customer: { id: 'cust-1' },
      staff: { id: 'staff-1' },
      branch: { id: 'b1' },
      ...over,
    });
    const found = () =>
      dataSource.query.mockResolvedValueOnce([
        { id: 'appt-1', tenant_id: TENANT },
      ]);
    const emitted = () => (service as any).emitter.emit as jest.Mock;

    it('does nothing at all when the TTL is 0 (switched off)', async () => {
      const res = await service.expireUnpaidBookings(0);
      expect(res).toEqual({ scanned: 0, expired: 0, skipped: 0 });
      expect(dataSource.query).not.toHaveBeenCalled();
    });

    it('asks only for unpaid, unconfirmed bookings older than the TTL with no captured or in-flight payment', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      await service.expireUnpaidBookings(15);
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(sql).toContain("a.status = 'PENDING_PAYMENT'");
      expect(sql).toContain('NOT EXISTS');
      expect(sql).toContain("'PAID'");
      expect(sql).toContain("p.status = 'PENDING'");
      expect(params[0]).toBe(15);
    });

    it('cancels a stale unpaid booking, records who/why (no actor), and tells the rest of the system', async () => {
      found();
      repo(Appointment).findOne.mockResolvedValueOnce(pending());
      manager.query.mockResolvedValueOnce([]); // nothing captured under the lock

      const res = await service.expireUnpaidBookings(15);

      expect(res).toMatchObject({ scanned: 1, expired: 1, skipped: 0 });
      const saved = repo(Appointment).save.mock.calls[0][0];
      expect(saved.status).toBe(AppointmentStatus.CANCELLED);
      expect(saved.payment_status).toBe(AppointmentPaymentStatus.UNPAID); // no refund, no payment claim
      expect(
        repo(AppointmentStatusLog).create.mock.calls[0][0].triggered_by ?? null,
      ).toBeNull();
      expect(emitted()).toHaveBeenCalledWith(
        'appointment.cancelled',
        expect.objectContaining({ reason: 'Not paid within 15 minutes' }),
      );
    });

    it('GAP-04: an expired unpaid hold gives the clinic its monthly appointment unit back', async () => {
      found();
      repo(Appointment).findOne.mockResolvedValueOnce(
        pending({ created_at: new Date() }),
      );
      manager.query.mockResolvedValueOnce([]);

      await service.expireUnpaidBookings(15);

      expect(usage.release).toHaveBeenCalledWith(TENANT, 'APPOINTMENTS', 1);
    });

    it('GAP-04: nothing is returned when the hold was NOT expired (money captured meanwhile)', async () => {
      found();
      repo(Appointment).findOne.mockResolvedValueOnce(
        pending({ created_at: new Date() }),
      );
      manager.query.mockResolvedValueOnce([{ '?column?': 1 }]);

      await service.expireUnpaidBookings(15);

      expect(usage.release).not.toHaveBeenCalled();
    });

    it('leaves it alone when money was captured (or an attempt opened) between the scan and the lock', async () => {
      found();
      repo(Appointment).findOne.mockResolvedValueOnce(pending());
      manager.query.mockResolvedValueOnce([{ '?column?': 1 }]);

      const res = await service.expireUnpaidBookings(15);

      expect(res).toMatchObject({ expired: 0, skipped: 1 });
      expect(repo(Appointment).save).not.toHaveBeenCalled();
      expect(emitted()).not.toHaveBeenCalled();
    });

    it('leaves it alone when it was confirmed meanwhile', async () => {
      found();
      repo(Appointment).findOne.mockResolvedValueOnce(
        pending({ status: AppointmentStatus.CONFIRMED }),
      );
      const res = await service.expireUnpaidBookings(15);
      expect(res).toMatchObject({ expired: 0, skipped: 1 });
      expect(repo(Appointment).save).not.toHaveBeenCalled();
    });

    it('one booking failing does not stop the rest', async () => {
      dataSource.query.mockResolvedValueOnce([
        { id: 'a1', tenant_id: TENANT },
        { id: 'a2', tenant_id: TENANT },
      ]);
      repo(Appointment)
        .findOne.mockRejectedValueOnce(new Error('db blip'))
        .mockResolvedValueOnce(pending({ id: 'a2' }));
      manager.query.mockResolvedValueOnce([]);
      const res = await service.expireUnpaidBookings(15);
      expect(res).toMatchObject({ scanned: 2, expired: 1, skipped: 1 });
    });
  });

  describe('cancel', () => {
    const loadAppointment = (overrides: Record<string, unknown> = {}) =>
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        tenant: { id: TENANT },
        status: AppointmentStatus.CONFIRMED,
        branch: { id: 'b1' },
        staff: { id: 's1' },
        total_amount: 200,
        ...overrides,
      });

    it('cancels and marks REFUNDED on a full refund', async () => {
      loadAppointment();
      await service.cancel(TENANT, USER, 'appt-1', {
        reason: 'x',
        refundAmount: 200,
      } as any);
      const saved = repo(Appointment).save.mock.calls[0][0];
      expect(saved.status).toBe(AppointmentStatus.CANCELLED);
      expect(saved.payment_status).toBe(AppointmentPaymentStatus.REFUNDED);
    });

    it('marks PARTIALLY_REFUNDED on a partial refund', async () => {
      loadAppointment();
      await service.cancel(TENANT, USER, 'appt-1', { refundAmount: 50 } as any);
      const saved = repo(Appointment).save.mock.calls[0][0];
      expect(saved.payment_status).toBe(
        AppointmentPaymentStatus.PARTIALLY_REFUNDED,
      );
    });

    it('refuses a refundAmount above the appointment total (SEC-09)', async () => {
      loadAppointment();
      await expect(
        service.cancel(TENANT, USER, 'appt-1', { refundAmount: 500 } as any),
      ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
      expect(repo(Appointment).save).not.toHaveBeenCalled();
    });

    describe('refund cap by the amount actually paid (R-07)', () => {
      const held = (n: number, amount: number) =>
        manager.query.mockResolvedValueOnce([{ n, held: String(amount) }]);

      it('refuses a refund above what the online payments still hold, even under the total', async () => {
        loadAppointment({
          payment_status: AppointmentPaymentStatus.DEPOSIT_PAID,
        });
        held(1, 60); // a 60 deposit was paid against a 200 total
        await expect(
          service.cancel(TENANT, USER, 'appt-1', { refundAmount: 100 } as any),
        ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
        expect(repo(Appointment).save).not.toHaveBeenCalled();
      });

      it('caps by the online payments when the appointment total is null', async () => {
        loadAppointment({ total_amount: null });
        held(1, 40);
        await expect(
          service.cancel(TENANT, USER, 'appt-1', { refundAmount: 41 } as any),
        ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
      });

      it('allows a refund up to the held amount and leaves the payment axis to the Refunds flow', async () => {
        loadAppointment({ payment_status: AppointmentPaymentStatus.PAID });
        held(1, 200);
        await service.cancel(TENANT, USER, 'appt-1', {
          refundAmount: 120,
        } as any);
        const saved = repo(Appointment).save.mock.calls[0][0];
        expect(saved.status).toBe(AppointmentStatus.CANCELLED);
        expect(saved.payment_status).toBe(AppointmentPaymentStatus.PAID);
      });

      it('refuses to record a refund on a booking that was never paid', async () => {
        loadAppointment({ payment_status: AppointmentPaymentStatus.UNPAID });
        manager.query.mockResolvedValueOnce([{ n: 0, held: '0' }]);
        await expect(
          service.cancel(TENANT, USER, 'appt-1', { refundAmount: 50 } as any),
        ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
        expect(repo(Appointment).save).not.toHaveBeenCalled();
      });

      it('does not query payments at all when no refund is recorded', async () => {
        loadAppointment();
        await service.cancel(TENANT, USER, 'appt-1', { reason: 'x' } as any);
        expect(
          manager.query.mock.calls.some((c: any[]) =>
            String(c[0]).includes('FROM payments'),
          ),
        ).toBe(false);
      });
    });

    it('refuses to cancel an already-terminal appointment', async () => {
      loadAppointment({ status: AppointmentStatus.CANCELLED });
      await expect(
        service.cancel(TENANT, USER, 'appt-1', {} as any),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
      expect(usage.release).not.toHaveBeenCalled();
    });

    // GAP-04 — `create` takes one monthly appointment unit; a cancelled booking gives it back.
    describe('returns the monthly appointment unit (GAP-04)', () => {
      it('releases one unit for a booking made this month', async () => {
        loadAppointment({ created_at: new Date() });
        await service.cancel(TENANT, USER, 'appt-1', { reason: 'x' } as any);
        expect(usage.release).toHaveBeenCalledTimes(1);
        expect(usage.release).toHaveBeenCalledWith(TENANT, 'APPOINTMENTS', 1);
      });

      it('does NOT release for a booking made in an earlier month — that month is closed', async () => {
        loadAppointment({ created_at: new Date('2020-01-15T10:00:00Z') });
        await service.cancel(TENANT, USER, 'appt-1', { reason: 'x' } as any);
        expect(usage.release).not.toHaveBeenCalled();
      });

      it('never fails the cancellation when the refund of the unit fails', async () => {
        loadAppointment({ created_at: new Date() });
        usage.release.mockRejectedValueOnce(new Error('usage row locked'));
        await expect(
          service.cancel(TENANT, USER, 'appt-1', { reason: 'x' } as any),
        ).resolves.toBeDefined();
      });
    });

    // ── T019 (spec 014): origin persisted on the audit row ────────────
    it('T019: defaults origin to STAFF when omitted (regression — every existing caller)', async () => {
      loadAppointment();
      await service.cancel(TENANT, USER, 'appt-1', { reason: 'x' } as any);
      expect(repo(AppointmentCancellation).create).toHaveBeenCalledWith(
        expect.objectContaining({ origin: AppointmentActionOrigin.STAFF }),
      );
    });

    it('T019: persists PATIENT origin when the caller supplies it', async () => {
      loadAppointment();
      await service.cancel(
        TENANT,
        USER,
        'appt-1',
        { reason: 'x' } as any,
        AppointmentActionOrigin.PATIENT,
      );
      expect(repo(AppointmentCancellation).create).toHaveBeenCalledWith(
        expect.objectContaining({ origin: AppointmentActionOrigin.PATIENT }),
      );
    });

    it('a null userId (patient-initiated, no staff actor) omits cancelled_by rather than storing a placeholder id', async () => {
      loadAppointment();
      await service.cancel(
        TENANT,
        null,
        'appt-1',
        { reason: 'x' } as any,
        AppointmentActionOrigin.PATIENT,
      );
      const created = repo(AppointmentCancellation).create.mock.calls[0][0];
      expect(created.cancelled_by).toBeUndefined();
    });
  });

  describe('reschedule', () => {
    it('re-validates the new window via the availability engine (excluding itself)', async () => {
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        tenant: { id: TENANT },
        status: AppointmentStatus.CONFIRMED,
        branch: { id: 'b1' },
        staff: { id: 's1' },
        start_at: new Date('2026-07-01T10:00:00Z'),
        end_at: new Date('2026-07-01T10:30:00Z'),
      });

      await service.reschedule(TENANT, USER, 'appt-1', {
        newStartAt: '2026-07-02T12:00:00.000Z',
      } as any);

      expect(availability.assertBookable).toHaveBeenCalledWith(
        TENANT,
        'b1',
        's1',
        expect.any(Date),
        expect.any(Date),
        expect.objectContaining({ excludeAppointmentId: 'appt-1', manager }),
      );
    });

    const loadForReschedule = () =>
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        tenant: { id: TENANT },
        status: AppointmentStatus.CONFIRMED,
        branch: { id: 'b1' },
        staff: { id: 's1' },
        start_at: new Date('2026-07-01T10:00:00Z'),
        end_at: new Date('2026-07-01T10:30:00Z'),
      });

    // Concurrent writers into one window can make Postgres abort one with 40P01
    // (deadlock) instead of 23P01. The abort rolls the transaction back in
    // full, so the write is re-run and the loser gets the normal conflict.
    describe('deadlock victim (40P01) on the window write', () => {
      const deadlock = () =>
        new QueryFailedError(
          'UPDATE "appointments"',
          [],
          Object.assign(new Error('deadlock detected'), { code: '40P01' }),
        );

      it('re-runs the whole transaction and succeeds when the retry wins', async () => {
        loadForReschedule();
        loadForReschedule();
        dataSource.transaction.mockImplementationOnce(async () => {
          throw deadlock();
        });

        await expect(
          service.reschedule(TENANT, USER, 'appt-1', {
            newStartAt: '2026-07-02T12:00:00.000Z',
          } as any),
        ).resolves.toBeDefined();
        expect(dataSource.transaction).toHaveBeenCalledTimes(2);
      });

      it('surfaces the real conflict (not a 500) when the retry loses the race', async () => {
        loadForReschedule();
        loadForReschedule();
        dataSource.transaction.mockImplementationOnce(async () => {
          throw deadlock();
        });
        availability.assertBookable.mockRejectedValueOnce(
          new AppError(ErrorCode.SLOT_ALREADY_BOOKED),
        );

        await expect(
          service.reschedule(TENANT, USER, 'appt-1', {
            newStartAt: '2026-07-02T12:00:00.000Z',
          } as any),
        ).rejects.toMatchObject({ code: ErrorCode.SLOT_ALREADY_BOOKED });
      });

      it('gives up after a bounded number of attempts and rethrows the original error', async () => {
        dataSource.transaction.mockImplementation(async () => {
          throw deadlock();
        });

        await expect(
          service.reschedule(TENANT, USER, 'appt-1', {
            newStartAt: '2026-07-02T12:00:00.000Z',
          } as any),
        ).rejects.toMatchObject({ code: '40P01' });
        expect(dataSource.transaction).toHaveBeenCalledTimes(4);
      });

      it('does not retry any other database error', async () => {
        dataSource.transaction.mockImplementationOnce(async () => {
          throw new QueryFailedError(
            'UPDATE "appointments"',
            [],
            Object.assign(new Error('boom'), { code: '23P01' }),
          );
        });

        await expect(
          service.reschedule(TENANT, USER, 'appt-1', {
            newStartAt: '2026-07-02T12:00:00.000Z',
          } as any),
        ).rejects.toMatchObject({ code: '23P01' });
        expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      });
    });

    // ── T019 (spec 014): origin persisted on the audit row ────────────
    it('T019: defaults origin to STAFF when omitted (regression — every existing caller)', async () => {
      loadForReschedule();
      await service.reschedule(TENANT, USER, 'appt-1', {
        newStartAt: '2026-07-02T12:00:00.000Z',
      } as any);
      expect(repo(AppointmentReschedule).create).toHaveBeenCalledWith(
        expect.objectContaining({ origin: AppointmentActionOrigin.STAFF }),
      );
    });

    // A patient-origin reschedule refuses a past time (GAP-19), so these use a
    // moment that is always in the future rather than a fixed calendar date.
    const inAWeek = () => new Date(Date.now() + 7 * 86_400_000).toISOString();

    it('T019: persists PATIENT origin when the caller supplies it', async () => {
      loadForReschedule();
      await service.reschedule(
        TENANT,
        USER,
        'appt-1',
        { newStartAt: inAWeek() } as any,
        AppointmentActionOrigin.PATIENT,
      );
      expect(repo(AppointmentReschedule).create).toHaveBeenCalledWith(
        expect.objectContaining({ origin: AppointmentActionOrigin.PATIENT }),
      );
    });

    it('GAP-19: a patient-origin reschedule into the past is refused and writes nothing', async () => {
      loadForReschedule();
      await expect(
        service.reschedule(
          TENANT,
          null,
          'appt-1',
          { newStartAt: new Date(Date.now() - 3_600_000).toISOString() } as any,
          AppointmentActionOrigin.PATIENT,
        ),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(repo(AppointmentReschedule).create).not.toHaveBeenCalled();
    });

    it('GAP-19: staff keep deliberate backdating (a past time is still accepted for STAFF)', async () => {
      loadForReschedule();
      await service.reschedule(TENANT, USER, 'appt-1', {
        newStartAt: '2026-07-02T12:00:00.000Z',
      } as any);
      expect(repo(AppointmentReschedule).create).toHaveBeenCalled();
    });

    it('a null userId (patient-initiated, no staff actor) omits rescheduled_by rather than storing a placeholder id', async () => {
      loadForReschedule();
      await service.reschedule(
        TENANT,
        null,
        'appt-1',
        { newStartAt: inAWeek() } as any,
        AppointmentActionOrigin.PATIENT,
      );
      const created = repo(AppointmentReschedule).create.mock.calls[0][0];
      expect(created.rescheduled_by).toBeUndefined();
    });
  });

  describe('findOne / remove', () => {
    it('throws NOT_FOUND for a missing or cross-tenant appointment', async () => {
      appointments.findOne.mockResolvedValueOnce(null);
      await expect(service.findOne(TENANT, 'nope')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    });

    it('refuses to delete a non-terminal appointment', async () => {
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        status: AppointmentStatus.CONFIRMED,
        branch: { id: 'b1' },
      });
      await expect(
        service.remove(TENANT, USER, 'appt-1'),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    });

    it('soft-deletes a cancelled appointment', async () => {
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        status: AppointmentStatus.CANCELLED,
        branch: { id: 'b1' },
      });
      await service.remove(TENANT, USER, 'appt-1');
      expect(repo(Appointment).softRemove).toHaveBeenCalled();
    });

    it("404s and deletes nothing when the appointment is in a sibling branch (SEC-02)", async () => {
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        status: AppointmentStatus.CANCELLED,
        branch: { id: 'sibling' },
      });
      branchScopeIsAllowed.mockReturnValueOnce(false);
      await expect(
        service.remove(TENANT, USER, 'appt-1'),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(repo(Appointment).softRemove).not.toHaveBeenCalled();
    });
  });

  describe('findAll', () => {
    it('returns a tenant-scoped paginated result with filters applied', async () => {
      appointments.findAndCount.mockResolvedValueOnce([[{ id: 'a1' }], 1]);
      const result = await service.findAll(
        TENANT,
        {
          page: 1,
          limit: 10,
          status: AppointmentStatus.CONFIRMED,
          branchId: 'b1',
          staffId: 's1',
          customerId: 'c1',
          from: '2026-07-01T00:00:00Z',
          to: '2026-07-31T00:00:00Z',
        } as any,
        FULL_ACCESS_CALLER,
      );

      expect(result).toEqual({
        data: [{ id: 'a1' }],
        total: 1,
        page: 1,
        limit: 10,
      });
      const arg = appointments.findAndCount.mock.calls[0][0];
      expect(arg.where).toEqual(
        expect.objectContaining({
          tenant: { id: TENANT },
          staff: { id: 's1' },
        }),
      );
    });

    it('orders by start_at DESCENDING by default (order not supplied)', async () => {
      appointments.findAndCount.mockResolvedValueOnce([[], 0]);
      await service.findAll(
        TENANT,
        { page: 1, limit: 10 } as any,
        FULL_ACCESS_CALLER,
      );

      const arg = appointments.findAndCount.mock.calls[0][0];
      // Ties on start_at are common (several staff, one slot) — `id` keeps pages stable.
      expect(arg.order).toEqual({ start_at: 'DESC', id: 'DESC' });
    });

    it('honours order=ASC — reaches the repository as ASCENDING', async () => {
      appointments.findAndCount.mockResolvedValueOnce([[], 0]);
      await service.findAll(
        TENANT,
        { page: 1, limit: 10, order: 'ASC' } as any,
        FULL_ACCESS_CALLER,
      );

      const arg = appointments.findAndCount.mock.calls[0][0];
      expect(arg.order).toEqual({ start_at: 'ASC', id: 'ASC' });
    });

    /** Reads the SQL and named parameters out of the `Raw(...)` id filter `findAll` builds. */
    const serviceFilterOf = (arg: any) => {
      const op = arg.where.id;
      return {
        sql: String(op.getSql('a')),
        params: op.objectLiteralParameters as Record<string, any>,
      };
    };

    it('filters by serviceIds (ANY-of match) when provided', async () => {
      appointments.findAndCount.mockResolvedValueOnce([[], 0]);
      await service.findAll(
        TENANT,
        { page: 1, limit: 10, serviceIds: ['svc-1', 'svc-2'] } as any,
        FULL_ACCESS_CALLER,
      );

      const arg = appointments.findAndCount.mock.calls[0][0];
      const { sql, params } = serviceFilterOf(arg);
      expect(sql).toContain('IN (:...svcFilterIds)');
      expect(params.svcFilterIds).toEqual(['svc-1', 'svc-2']);
      // BE-01: a subquery on the id — NOT a condition on the loaded `services` relation, which
      // would truncate each appointment's reported services to the matching ones.
      expect(arg.where.services).toBeUndefined();
    });

    it('never matches a service id belonging to another tenant (tenant pinned on the join, not just the top-level scope)', async () => {
      appointments.findAndCount.mockResolvedValueOnce([[], 0]);
      await service.findAll(
        TENANT,
        { page: 1, limit: 10, serviceIds: ['foreign-svc'] } as any,
        FULL_ACCESS_CALLER,
      );

      const arg = appointments.findAndCount.mock.calls[0][0];
      const { sql, params } = serviceFilterOf(arg);
      expect(sql).toContain('aps."tenantId" = :svcFilterTenant');
      expect(params.svcFilterTenant).toBe(TENANT);
    });

    it('omits the services filter entirely when serviceIds is not provided', async () => {
      appointments.findAndCount.mockResolvedValueOnce([[], 0]);
      await service.findAll(
        TENANT,
        { page: 1, limit: 10 } as any,
        FULL_ACCESS_CALLER,
      );

      const arg = appointments.findAndCount.mock.calls[0][0];
      expect(arg.where.services).toBeUndefined();
    });
  });

  describe('ownership scoping (appointments.read_own)', () => {
    const OWN_CALLER = {
      id: 'doctor-1',
      permissions: [PERMISSION.APPOINTMENTS_READ_OWN],
    };

    describe('findAll', () => {
      it("forces the staff filter to the caller's own StaffProfile, ignoring query.staffId", async () => {
        staffScope.resolveOwnStaffId.mockResolvedValueOnce('staff-doctor-1');
        appointments.findAndCount.mockResolvedValueOnce([[{ id: 'a1' }], 1]);

        await service.findAll(
          TENANT,
          { page: 1, limit: 10, staffId: 'someone-elses-staff-id' } as any,
          OWN_CALLER,
        );

        expect(staffScope.resolveOwnStaffId).toHaveBeenCalledWith(
          TENANT,
          'doctor-1',
        );
        const arg = appointments.findAndCount.mock.calls[0][0];
        expect(arg.where.staff).toEqual({ id: 'staff-doctor-1' });
      });

      it('returns an empty page without querying when the caller has no StaffProfile', async () => {
        staffScope.resolveOwnStaffId.mockResolvedValueOnce(null);
        const result = await service.findAll(
          TENANT,
          { page: 1, limit: 10 } as any,
          OWN_CALLER,
        );
        expect(result).toEqual({ data: [], total: 0, page: 1, limit: 10 });
        expect(appointments.findAndCount).not.toHaveBeenCalled();
      });
    });

    describe('findOne', () => {
      it("returns the appointment when it belongs to the caller's own StaffProfile", async () => {
        appointments.findOne.mockResolvedValueOnce({
          id: 'appt-1',
          staff: { id: 'staff-doctor-1' },
        });
        staffScope.resolveOwnStaffId.mockResolvedValueOnce('staff-doctor-1');

        await expect(
          service.findOne(TENANT, 'appt-1', OWN_CALLER),
        ).resolves.toEqual(expect.objectContaining({ id: 'appt-1' }));
      });

      it("returns NOT_FOUND (never a distinguishable forbidden) for another staff member's appointment", async () => {
        appointments.findOne.mockResolvedValueOnce({
          id: 'appt-1',
          staff: { id: 'someone-elses-staff-id' },
        });
        staffScope.resolveOwnStaffId.mockResolvedValueOnce('staff-doctor-1');

        await expect(
          service.findOne(TENANT, 'appt-1', OWN_CALLER),
        ).rejects.toMatchObject({
          code: ErrorCode.NOT_FOUND,
        });
      });

      it('returns NOT_FOUND when the caller has no StaffProfile at all', async () => {
        appointments.findOne.mockResolvedValueOnce({
          id: 'appt-1',
          staff: { id: 'staff-doctor-1' },
        });
        staffScope.resolveOwnStaffId.mockResolvedValueOnce(null);

        await expect(
          service.findOne(TENANT, 'appt-1', OWN_CALLER),
        ).rejects.toMatchObject({
          code: ErrorCode.NOT_FOUND,
        });
      });

      it('is unrestricted when no caller is passed (internal call sites)', async () => {
        appointments.findOne.mockResolvedValueOnce({
          id: 'appt-1',
          staff: { id: 'anyone' },
        });
        await expect(service.findOne(TENANT, 'appt-1')).resolves.toEqual(
          expect.objectContaining({ id: 'appt-1' }),
        );
        expect(staffScope.resolveOwnStaffId).not.toHaveBeenCalled();
      });
    });

    describe('listNotes / getTimeline', () => {
      it("listNotes 404s for another staff member's appointment before touching notes", async () => {
        appointments.findOne.mockResolvedValueOnce({
          id: 'appt-1',
          staff: { id: 'someone-elses-staff-id' },
        });
        staffScope.resolveOwnStaffId.mockResolvedValueOnce('staff-doctor-1');

        await expect(
          service.listNotes(TENANT, 'appt-1', OWN_CALLER),
        ).rejects.toMatchObject({
          code: ErrorCode.NOT_FOUND,
        });
        expect(notesRepo.find).not.toHaveBeenCalled();
      });

      it("getTimeline 404s for another staff member's appointment", async () => {
        appointments.findOne.mockResolvedValueOnce({
          id: 'appt-1',
          staff: { id: 'someone-elses-staff-id' },
        });
        staffScope.resolveOwnStaffId.mockResolvedValueOnce('staff-doctor-1');

        await expect(
          service.getTimeline(TENANT, 'appt-1', OWN_CALLER),
        ).rejects.toMatchObject({
          code: ErrorCode.NOT_FOUND,
        });
      });
    });
  });

  describe('update', () => {
    const loadConfirmed = () =>
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        tenant: { id: TENANT },
        status: AppointmentStatus.CONFIRMED,
        branch: { id: 'b1' },
        staff: { id: 's1' },
        start_at: new Date('2026-07-01T10:00:00Z'),
        end_at: new Date('2026-07-01T10:30:00Z'),
      });

    it('re-validates availability when staff is reassigned', async () => {
      loadConfirmed();
      repo(StaffProfile).findOne.mockResolvedValue({
        id: 's2',
        is_available_for_booking: true,
        user: { id: 'u-s2' },
      });
      manager.query.mockResolvedValue([{ '?column?': 1 }]);
      // Unconfigured legacy clinic — no schedules anywhere, so the branch rule
      // has no opinion and the reassignment proceeds as it always did.
      repo(StaffSchedule).exists.mockResolvedValue(false);

      await service.update(TENANT, USER, 'appt-1', { staffId: 's2' } as any);

      expect(availability.assertBookable).toHaveBeenCalledWith(
        TENANT,
        'b1',
        's2',
        expect.any(Date),
        expect.any(Date),
        expect.objectContaining({ excludeAppointmentId: 'appt-1', manager }),
      );
    });

    it('rejects reassigning to staff outside branch manager/doctor/nurse before availability', async () => {
      loadConfirmed();
      repo(StaffProfile).findOne.mockResolvedValue({
        id: 's2',
        is_available_for_booking: true,
        user: { id: 'u-s2' },
      });
      repo(StaffSchedule).exists.mockResolvedValue(false);
      manager.query.mockResolvedValue([]);

      await expect(
        service.update(TENANT, USER, 'appt-1', { staffId: 's2' } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(availability.assertBookable).not.toHaveBeenCalled();
    });

    it('judges a reassignment to a medical provider against the booked services', async () => {
      loadConfirmed();
      repo(StaffProfile).findOne.mockResolvedValue({
        id: 's2',
        is_available_for_booking: true,
        is_medical_provider: true,
      });
      repo(StaffSchedule).exists.mockResolvedValue(false);
      repo(AppointmentServiceEntity).find.mockResolvedValue([
        { service: { id: 'svc-booked' } },
      ]);
      manager.query.mockResolvedValue([{ classified: false, assigned: true }]);

      await expect(
        service.update(TENANT, USER, 'appt-1', { staffId: 's2' } as any),
      ).rejects.toMatchObject({ code: ErrorCode.PROVIDER_NOT_COMPATIBLE });
      expect(manager.query).toHaveBeenCalledWith(expect.any(String), [
        's2',
        TENANT,
        ['svc-booked'],
      ]);
      expect(availability.assertBookable).not.toHaveBeenCalled();
    });

    it('updates notes only without touching availability', async () => {
      loadConfirmed();
      await service.update(TENANT, USER, 'appt-1', {
        notes: 'call ahead',
      } as any);
      expect(availability.assertBookable).not.toHaveBeenCalled();
    });

    it('refuses to update a terminal appointment', async () => {
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        tenant: { id: TENANT },
        status: AppointmentStatus.COMPLETED,
        branch: { id: 'b1' },
        staff: { id: 's1' },
      });
      await expect(
        service.update(TENANT, USER, 'appt-1', { notes: 'x' } as any),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    });
  });

  describe('setServices', () => {
    const compatibility = (classified: boolean) =>
      manager.query.mockImplementation(async (sql: string) =>
        sql.includes('AS classified') ? [{ classified, assigned: true }] : [],
      );
    beforeEach(() => compatibility(true));

    it('refuses services the appointment provider cannot perform', async () => {
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        tenant: { id: TENANT },
        status: AppointmentStatus.CONFIRMED,
        branch: { id: 'b1' },
        staff: { id: 's1' },
        start_at: new Date('2026-07-01T10:00:00Z'),
        end_at: new Date('2026-07-01T10:30:00Z'),
      });
      repo(Service).find.mockResolvedValue([
        { id: 'svc1', duration_minutes: 30, base_price: 100, is_active: true },
      ]);
      compatibility(false);

      await expect(
        service.setServices(TENANT, USER, 'appt-1', {
          serviceIds: ['svc1'],
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.PROVIDER_NOT_COMPATIBLE });
      expect(repo(AppointmentServiceEntity).delete).not.toHaveBeenCalled();
    });

    /** An existing 10:00–10:45 appointment (45 min of services attached). */
    const existing = (endMinutes = 45) =>
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        tenant: { id: TENANT },
        status: AppointmentStatus.CONFIRMED,
        branch: { id: 'b1' },
        staff: { id: 's1' },
        start_at: new Date('2026-07-01T10:00:00Z'),
        end_at: new Date(
          new Date('2026-07-01T10:00:00Z').getTime() + endMinutes * 60_000,
        ),
      });

    // D5: a switched-off category refuses NEW services only; a service that
    // is already on the appointment may stay, so re-saving it never fails.
    it('D5: keeps a service already on the appointment, refuses a newly added one', async () => {
      const disabledCategory = (sql: string) =>
        sql.includes('service_categories') && sql.includes('NOT (');
      repo(Service).find.mockResolvedValue([
        { id: 'svc1', duration_minutes: 45, base_price: 150, is_active: true },
        { id: 'svc2', duration_minutes: 15, base_price: 50, is_active: true },
      ]);
      // svc1 is already on the appointment.
      repo(AppointmentServiceEntity).find.mockResolvedValue([
        { service: { id: 'svc1' } },
      ]);
      manager.query.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('AS classified')) return [{ classified: true, assigned: true }];
        if (disabledCategory(sql))
          return (params![1] as string[])
            .filter((id) => id === 'svc1' || id === 'svc2')
            .map((service_id) => ({ service_id }));
        return [];
      });

      existing();
      await expect(
        service.setServices(TENANT, USER, 'appt-1', {
          serviceIds: ['svc1', 'svc2'],
        } as any),
      ).rejects.toMatchObject({
        code: ErrorCode.SERVICE_CATEGORY_DISABLED,
        publicContext: { serviceIds: ['svc2'] },
      });

      repo(Service).find.mockResolvedValue([
        { id: 'svc1', duration_minutes: 45, base_price: 150, is_active: true },
      ]);
      existing();
      await expect(
        service.setServices(TENANT, USER, 'appt-1', {
          serviceIds: ['svc1'],
        } as any),
      ).resolves.toBeDefined();
    });

    it('replaces services and recomputes the window/total', async () => {
      existing();
      repo(Service).find.mockResolvedValue([
        { id: 'svc1', duration_minutes: 45, base_price: 150, is_active: true },
      ]);

      await service.setServices(TENANT, USER, 'appt-1', {
        serviceIds: ['svc1'],
      } as any);

      expect(repo(AppointmentServiceEntity).delete).toHaveBeenCalledWith({
        appointment: { id: 'appt-1' },
      });
      const saved = repo(Appointment).save.mock.calls[0][0];
      expect(saved.total_amount).toBe(150);
    });

    // Swapping in a longer service MOVES the appointment's end — it can run into
    // the doctor's next booking, past the end of their shift, or into a blocked
    // period. This was the one write path that changed the window without
    // re-validating it.
    it('re-validates the NEW window when a longer service extends it', async () => {
      existing(45);
      repo(Service).find.mockResolvedValue([
        { id: 'svc2', duration_minutes: 90, base_price: 300, is_active: true },
      ]);

      await service.setServices(TENANT, USER, 'appt-1', {
        serviceIds: ['svc2'],
      } as any);

      expect(availability.assertBookable).toHaveBeenCalledWith(
        TENANT,
        'b1',
        's1',
        new Date('2026-07-01T10:00:00Z'),
        new Date('2026-07-01T11:30:00Z'),
        expect.objectContaining({ excludeAppointmentId: 'appt-1' }),
      );
    });

    it('rejects the change when the extended window is not available', async () => {
      existing(45);
      repo(Service).find.mockResolvedValue([
        { id: 'svc2', duration_minutes: 90, base_price: 300, is_active: true },
      ]);
      availability.assertBookable.mockRejectedValueOnce(
        Object.assign(new Error('conflict'), {
          code: ErrorCode.STAFF_NOT_AVAILABLE,
        }),
      );

      await expect(
        service.setServices(TENANT, USER, 'appt-1', {
          serviceIds: ['svc2'],
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.STAFF_NOT_AVAILABLE });
      expect(repo(Appointment).save).not.toHaveBeenCalled();
    });

    // A pure re-pricing (same total duration) must stay a cheap write.
    it('skips the availability check when the window is unchanged', async () => {
      existing(45);
      repo(Service).find.mockResolvedValue([
        { id: 'svc3', duration_minutes: 45, base_price: 999, is_active: true },
      ]);

      await service.setServices(TENANT, USER, 'appt-1', {
        serviceIds: ['svc3'],
      } as any);

      expect(availability.assertBookable).not.toHaveBeenCalled();
    });
  });

  describe('notes & timeline', () => {
    it('adds a note after a tenant + branch scoped write-load (SEC-02)', async () => {
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        branch: { id: 'b1' },
      });
      repo(AppointmentNote).save.mockResolvedValueOnce({ id: 'note-1' });
      const note = await service.addNote(TENANT, USER, 'appt-1', {
        content: 'hi',
      } as any);
      expect(note).toEqual({ id: 'note-1' });
      expect(branchScopeIsAllowed).toHaveBeenCalledWith(
        { branchIds: null },
        'b1',
      );
    });

    it("404s and writes nothing when the appointment is in a sibling branch (SEC-02)", async () => {
      repo(Appointment).findOne.mockResolvedValueOnce({
        id: 'appt-1',
        branch: { id: 'sibling' },
      });
      branchScopeIsAllowed.mockReturnValueOnce(false);
      await expect(
        service.addNote(TENANT, USER, 'appt-1', { content: 'hi' } as any),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(repo(AppointmentNote).save).not.toHaveBeenCalled();
    });

    it('lists notes for an appointment', async () => {
      appointments.findOne.mockResolvedValueOnce({ id: 'appt-1' });
      notesRepo.find.mockResolvedValueOnce([{ id: 'n1' }]);
      await expect(service.listNotes(TENANT, 'appt-1')).resolves.toEqual([
        { id: 'n1' },
      ]);
    });

    it('merges audit tables into a single chronological timeline', async () => {
      appointments.findOne.mockResolvedValueOnce({
        id: 'appt-1',
        created_at: new Date('2026-07-01T09:00:00Z'),
      });
      historyRepo.find.mockResolvedValueOnce([
        {
          created_at: new Date('2026-07-01T11:00:00Z'),
          old_status: 'CONFIRMED',
          new_status: 'COMPLETED',
        },
      ]);
      statusLogsRepo.find.mockResolvedValueOnce([
        { created_at: new Date('2026-07-01T10:00:00Z'), status: 'CONFIRMED' },
      ]);
      notesRepo.find.mockResolvedValueOnce([]);
      reschedulesRepo.find.mockResolvedValueOnce([]);
      cancellationsRepo.find.mockResolvedValueOnce([]);

      const timeline = await service.getTimeline(TENANT, 'appt-1');

      expect(timeline[0].type).toBe('created');
      // Sorted ascending by timestamp.
      const times = timeline.map((e) => e.at.getTime());
      expect(times).toEqual([...times].sort((a, b) => a - b));
    });
  });

  describe('listReminders (T055, FR-M015)', () => {
    it("404s for another tenant's appointment before ever querying reminders", async () => {
      appointments.findOne.mockResolvedValueOnce(null);
      await expect(
        service.listReminders(TENANT, 'appt-1'),
      ).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(scheduledNotificationsRepo.find).not.toHaveBeenCalled();
    });

    it('projects every reminder row — scheduled, sent, suppressed and failed — with reason and channel', async () => {
      appointments.findOne.mockResolvedValueOnce({ id: 'appt-1' });
      scheduledNotificationsRepo.find.mockResolvedValueOnce([
        {
          id: 'sched-1',
          source_ref: 'appointment-reminder:appt-1:1440',
          scheduled_at: new Date('2026-08-01T10:00:00Z'),
          status: 'SENT',
          channel: 'WHATSAPP',
          skip_reason: null,
          failure_reason: null,
        },
        {
          id: 'sched-2',
          source_ref: 'appointment-reminder:appt-1:60',
          scheduled_at: new Date('2026-08-02T09:00:00Z'),
          status: 'FAILED',
          channel: null,
          skip_reason: 'OPTED_OUT',
          failure_reason: null,
        },
      ]);

      const rows = await service.listReminders(TENANT, 'appt-1');

      expect(scheduledNotificationsRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tenant: { id: TENANT },
            source_ref: expect.anything(),
          }),
        }),
      );
      expect(rows).toEqual([
        {
          id: 'sched-1',
          leadMinutes: 1440,
          scheduledAt: new Date('2026-08-01T10:00:00Z'),
          status: 'SENT',
          channel: 'WHATSAPP',
          skipReason: null,
          failureReason: null,
        },
        {
          id: 'sched-2',
          leadMinutes: 60,
          scheduledAt: new Date('2026-08-02T09:00:00Z'),
          status: 'FAILED',
          channel: null,
          skipReason: 'OPTED_OUT',
          failureReason: null,
        },
      ]);
    });
  });

  /**
   * The clinic-wide Activity trail. Before this, a receptionist creating an
   * appointment wrote to `appointment_history` and `appointment_status_logs`
   * but NOTHING to `audit_logs` — so the owner's Activity page could not show
   * the single most common thing that happens in a clinic.
   */
  describe('activity audit trail', () => {
    const primeRefs = () => {
      repo(Branch).findOne.mockResolvedValue({
        id: 'b1',
        timezone: 'Asia/Riyadh',
      });
      repo(Customer).exists.mockResolvedValue(true);
      repo(StaffProfile).findOne.mockResolvedValue({
        id: 's1',
        is_available_for_booking: true,
      });
      repo(StaffSchedule).exists.mockResolvedValue(false);
      repo(Service).find.mockResolvedValue([
        { id: 'svc1', duration_minutes: 30, base_price: 100, is_active: true },
      ]);
      repo(Appointment).save.mockImplementation(async (e: any) => ({
        id: 'appt-1',
        ...e,
      }));
    };

    const createDto = {
      branchId: 'b1',
      customerId: 'c1',
      staffId: 's1',
      serviceIds: ['svc1'],
      startAt: '2026-07-01T10:00:00.000Z',
    } as any;

    it('records appointment.created with the AUTHENTICATED actor — never the customer or the booking owner', async () => {
      primeRefs();
      appointments.findOne.mockResolvedValue({
        ...reloaded,
        source: 'MANUAL',
        services: [{ service: { name: 'Dental cleaning' } }],
      });

      await service.create(TENANT, USER, createDto);

      expect(appointmentAudit.record).toHaveBeenCalledWith(
        'appointment.created',
        TENANT,
        'appt-1',
        expect.objectContaining({ status: expect.anything() }),
        expect.objectContaining({ actorUserId: USER }),
      );
    });

    it('carries the branch and the non-sensitive service label, and never the customer', async () => {
      primeRefs();
      appointments.findOne.mockResolvedValue({
        ...reloaded,
        source: 'MANUAL',
        customer: { id: 'cust-1', full_name: 'Ahmed Mohamed' },
        services: [{ service: { name: 'Dental cleaning' } }],
      });

      await service.create(TENANT, USER, createDto);

      const [, , , details, context] = appointmentAudit.record.mock.calls[0];
      expect(context).toMatchObject({
        branchId: 'b1',
        entityLabel: 'Dental cleaning',
      });
      // The patient's name must not reach `audit_logs` through any field.
      expect(JSON.stringify([details, context])).not.toContain('Ahmed Mohamed');
    });

    it('records AFTER the transaction commits, so an audit failure cannot fail the booking', async () => {
      primeRefs();
      appointments.findOne.mockResolvedValue({ ...reloaded, source: 'MANUAL' });
      appointmentAudit.record.mockRejectedValueOnce(new Error('audit db down'));

      // `record` is best-effort and swallows internally; this asserts the
      // booking survives even the pathological case where it does throw.
      await expect(service.create(TENANT, USER, createDto)).rejects.toThrow();
      // …and the appointment was still committed before that point.
      expect(repo(Appointment).save).toHaveBeenCalled();
    });

    it('does NOT record appointment.created for a PUBLIC_AI booking — that path has its own action', async () => {
      primeRefs();
      // PUBLIC_AI books under strict branch scope, so the staff member must
      // have an active schedule AT this branch (`primeRefs` models the looser
      // unconfigured-clinic case the other tests use).
      repo(StaffSchedule).exists.mockResolvedValue(true);
      appointments.findOne.mockResolvedValue({
        ...reloaded,
        source: 'PUBLIC_AI',
      });

      await service.create(TENANT, USER, {
        ...createDto,
        source: 'PUBLIC_AI',
        // The assistant sources also reject a past start time (PD-6/AI-027).
        startAt: new Date(Date.now() + 86_400_000).toISOString(),
      });

      expect(appointmentAudit.record).not.toHaveBeenCalled();
    });

    it('records appointment.status_changed with the previous status, so changedFields can name it', async () => {
      repo(Appointment).findOne.mockResolvedValue({
        id: 'appt-1',
        status: AppointmentStatus.CONFIRMED,
        branch: { id: 'b1' },
        staff: { id: 's1' },
        customer: { id: 'c1' },
      });
      appointments.findOne.mockResolvedValue({
        ...reloaded,
        status: AppointmentStatus.IN_PROGRESS,
      });

      await service.changeStatus(TENANT, USER, 'appt-1', {
        status: AppointmentStatus.IN_PROGRESS,
      } as any);

      expect(appointmentAudit.record).toHaveBeenCalledWith(
        'appointment.status_changed',
        TENANT,
        'appt-1',
        expect.anything(),
        expect.objectContaining({
          actorUserId: USER,
          before: { status: AppointmentStatus.CONFIRMED },
        }),
      );
    });

    it('records appointment.cancelled for a STAFF cancellation', async () => {
      repo(Appointment).findOne.mockResolvedValue({
        id: 'appt-1',
        status: AppointmentStatus.CONFIRMED,
        branch: { id: 'b1' },
        staff: { id: 's1' },
        customer: { id: 'c1' },
      });
      appointments.findOne.mockResolvedValue({
        ...reloaded,
        status: AppointmentStatus.CANCELLED,
      });

      await service.cancel(TENANT, USER, 'appt-1', {
        reason: 'Clinic closed',
      } as any);

      expect(appointmentAudit.record).toHaveBeenCalledWith(
        'appointment.cancelled',
        TENANT,
        'appt-1',
        expect.objectContaining({ reason: 'Clinic closed' }),
        expect.objectContaining({ actorUserId: USER }),
      );
    });

    it('does NOT record appointment.cancelled for a PATIENT cancellation — that path records its own action', async () => {
      repo(Appointment).findOne.mockResolvedValue({
        id: 'appt-1',
        status: AppointmentStatus.CONFIRMED,
        branch: { id: 'b1' },
        staff: { id: 's1' },
        customer: { id: 'c1' },
      });
      appointments.findOne.mockResolvedValue({
        ...reloaded,
        status: AppointmentStatus.CANCELLED,
      });

      await service.cancel(
        TENANT,
        null,
        'appt-1',
        { reason: 'Changed my mind' } as any,
        AppointmentActionOrigin.PATIENT,
      );

      expect(appointmentAudit.record).not.toHaveBeenCalled();
    });
  });
});
