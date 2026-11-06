import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { StaffScopeService } from '../../core/staff-scope/staff-scope.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { AppRedisService } from '../../queue/app-redis.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { PatientQueueService } from './patient-queue.service';
import { QueueEntry } from '../../entities/Calendar&Appointments/QueueEntry';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { BranchUser } from '../../entities/Multi Branch/BranchUser';
import { AppointmentsService } from '../appointment/appointment.service';
import {
  AppointmentPaymentStatus,
  AppointmentStatus,
  QueueState,
} from '../../entities/enums';
import { ErrorCode } from '../../common/errors';
import {
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';
const USER = 'u1';
const BRANCH = 'b1';
const TZ = 'Asia/Riyadh';

const OWNER = { id: USER, permissions: [PERMISSION.APPOINTMENTS_READ] };
const DOCTOR = { id: 'doc-user', permissions: [PERMISSION.APPOINTMENTS_READ_OWN] };

const appt = (id: string, startAt: Date, over: Record<string, unknown> = {}) => ({
  id,
  start_at: startAt,
  end_at: new Date(startAt.getTime() + 1_800_000),
  status: AppointmentStatus.CONFIRMED,
  payment_status: AppointmentPaymentStatus.PAID,
  customer: { id: `c-${id}`, full_name: `Patient ${id}` },
  staff: { id: 's1', title: 'Dr A', user: { full_name: 'Dr A' } },
  branch: { id: BRANCH, timezone: TZ },
  ...over,
});

describe('PatientQueueService — daily board + attendance', () => {
  let service: PatientQueueService;
  let entries: MockRepository;
  let appointments: MockRepository;
  let branches: MockRepository;
  let branchUsers: MockRepository;
  let staffScope: {
    resolveOwnStaffId: jest.Mock;
    assertMayDriveAppointment: jest.Mock;
  };
  let appts: { changeStatus: jest.Mock };

  beforeEach(async () => {
    entries = createMockRepository();
    appointments = createMockRepository();
    branches = createMockRepository();
    branchUsers = createMockRepository();
    staffScope = {
      resolveOwnStaffId: jest.fn(),
      assertMayDriveAppointment: jest.fn().mockResolvedValue(false),
    };
    appts = { changeStatus: jest.fn().mockResolvedValue({}) };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        PatientQueueService,
        { provide: getRepositoryToken(QueueEntry), useValue: entries },
        { provide: getRepositoryToken(Appointment), useValue: appointments },
        { provide: getRepositoryToken(Branch), useValue: branches },
        { provide: getRepositoryToken(BranchUser), useValue: branchUsers },
        { provide: AppointmentsService, useValue: appts },
        {
          provide: ActivityAuditService,
          useValue: { record: jest.fn().mockResolvedValue(undefined) },
        },
        BranchScopeService,
        {
          provide: AppRedisService,
          useValue: {
            application: {
              get: jest.fn().mockRejectedValue(new Error('no redis')),
              set: jest.fn().mockRejectedValue(new Error('no redis')),
            },
          },
        },
        { provide: TenantContextService, useValue: new TenantContextService() },
        { provide: StaffScopeService, useValue: staffScope },
      ],
    }).compile();
    service = moduleRef.get(PatientQueueService);
    branchUsers.find.mockResolvedValue([]); // tenant-wide
  });

  afterEach(() => jest.clearAllMocks());

  describe('day()', () => {
    it('404s a nonexistent / cross-tenant branch before reading appointments', async () => {
      branches.findOne.mockResolvedValueOnce(null);
      await expect(
        service.day(TENANT, OWNER, { branchId: 'x' } as any),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(appointments.find).not.toHaveBeenCalled();
    });

    it("refuses a branch outside the caller's assigned branches", async () => {
      branches.findOne.mockResolvedValueOnce({ id: BRANCH, timezone: TZ });
      branchUsers.find.mockResolvedValueOnce([{ branch: { id: 'other' } }]);
      await expect(
        service.day(TENANT, OWNER, { branchId: BRANCH } as any),
      ).rejects.toMatchObject({ code: ErrorCode.PERMISSION_DENIED });
      expect(appointments.find).not.toHaveBeenCalled();
    });

    it("shows an appointment with NO check-in as EXPECTED, using the branch's day bounds", async () => {
      branches.findOne.mockResolvedValueOnce({ id: BRANCH, timezone: TZ });
      appointments.find.mockResolvedValueOnce([
        appt('a1', new Date('2026-11-11T07:00:00Z')),
      ]);
      entries.find.mockResolvedValueOnce([]);

      const res = await service.day(TENANT, OWNER, {
        branchId: BRANCH,
        date: '2026-11-11',
      } as any);

      expect(res.date).toBe('2026-11-11');
      expect(res.scope.staff).toBe('ALL');
      expect(res.data).toHaveLength(1);
      expect(res.data[0]).toMatchObject({
        appointmentId: 'a1',
        entryId: null,
        attendance: 'EXPECTED',
        position: null,
      });

      // Riyadh is UTC+3 → local 2026-11-11 is [2026-11-10T21:00Z, 2026-11-11T21:00Z).
      const where = appointments.find.mock.calls[0][0].where;
      const [gte, lt] = (where.start_at as any).value;
      expect((gte.value as Date).toISOString()).toBe('2026-11-10T21:00:00.000Z');
      expect((lt.value as Date).toISOString()).toBe('2026-11-11T21:00:00.000Z');
      expect(where.tenant).toEqual({ id: TENANT });
      expect(where.branch).toEqual({ id: BRANCH });
    });

    it('a future day is not "today" (actions are read-only there)', async () => {
      branches.findOne.mockResolvedValueOnce({ id: BRANCH, timezone: TZ });
      appointments.find.mockResolvedValueOnce([]);
      const res = await service.day(TENANT, OWNER, {
        branchId: BRANCH,
        date: '2999-01-01',
      } as any);
      expect(res.isToday).toBe(false);
    });

    it('a doctor is forced to their OWN staff — dto.staffId is ignored', async () => {
      branches.findOne.mockResolvedValueOnce({ id: BRANCH, timezone: TZ });
      staffScope.resolveOwnStaffId.mockResolvedValueOnce('own-staff');
      appointments.find.mockResolvedValueOnce([]);

      const res = await service.day(TENANT, DOCTOR, {
        branchId: BRANCH,
        staffId: 'someone-else',
      } as any);

      expect(res.scope.staff).toBe('OWN');
      const where = appointments.find.mock.calls[0][0].where;
      expect(where.staff).toEqual({ id: 'own-staff' });
    });

    it('a doctor with no StaffProfile gets an empty board (fail-closed)', async () => {
      branches.findOne.mockResolvedValueOnce({ id: BRANCH, timezone: TZ });
      staffScope.resolveOwnStaffId.mockResolvedValueOnce(null);
      const res = await service.day(TENANT, DOCTOR, { branchId: BRANCH } as any);
      expect(res.data).toEqual([]);
      expect(res.scope.staff).toBe('OWN');
      expect(appointments.find).not.toHaveBeenCalled();
    });

    it('an owner/receptionist may filter by staffId', async () => {
      branches.findOne.mockResolvedValueOnce({ id: BRANCH, timezone: TZ });
      appointments.find.mockResolvedValueOnce([]);
      await service.day(TENANT, OWNER, {
        branchId: BRANCH,
        staffId: 'staff-9',
      } as any);
      expect(appointments.find.mock.calls[0][0].where.staff).toEqual({
        id: 'staff-9',
      });
    });
  });

  describe('attendance actions', () => {
    const today = () => new Date();
    const loadToday = (extra: Record<string, unknown> = {}) =>
      appointments.findOne.mockResolvedValueOnce(appt('a1', today(), extra));

    it('404s an unknown / cross-tenant appointment', async () => {
      appointments.findOne.mockResolvedValueOnce(null);
      await expect(
        service.markArrived(TENANT, USER, 'a1'),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });

    it("runs the doctor ownership check against the appointment's staff", async () => {
      loadToday();
      staffScope.assertMayDriveAppointment.mockRejectedValueOnce(
        Object.assign(new Error('nf'), { code: ErrorCode.NOT_FOUND }),
      );
      await expect(service.markArrived(TENANT, USER, 'a1')).rejects.toThrow();
      expect(staffScope.assertMayDriveAppointment).toHaveBeenCalledWith(
        TENANT,
        's1',
      );
      expect(entries.save).not.toHaveBeenCalled();
    });

    it('refuses an appointment that is not on the branch current day', async () => {
      appointments.findOne.mockResolvedValueOnce(
        appt('a1', new Date(Date.now() + 3 * 86_400_000)),
      );
      await expect(
        service.markArrived(TENANT, USER, 'a1'),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'NOT_TODAY' },
      });
    });

    it('arrived with no live entry delegates to checkIn', async () => {
      loadToday();
      entries.findOne.mockResolvedValueOnce(null);
      const checkIn = jest
        .spyOn(service, 'checkIn')
        .mockResolvedValueOnce({ id: 'qe' } as any);
      await service.markArrived(TENANT, USER, 'a1');
      expect(checkIn).toHaveBeenCalledWith(TENANT, USER, {
        appointmentId: 'a1',
      });
    });

    it('arrived on a SKIPPED patient puts them back in line (recall)', async () => {
      loadToday();
      entries.findOne.mockResolvedValueOnce({
        id: 'qe1',
        state: QueueState.SKIPPED,
      });
      const recall = jest
        .spyOn(service, 'recall')
        .mockResolvedValueOnce({ id: 'qe1' } as any);
      await service.markArrived(TENANT, USER, 'a1');
      expect(recall).toHaveBeenCalledWith(TENANT, USER, 'qe1');
    });

    it('arrived twice is a clean 409, not a second entry', async () => {
      loadToday();
      entries.findOne.mockResolvedValueOnce({
        id: 'qe1',
        state: QueueState.WAITING,
      });
      const checkIn = jest.spyOn(service, 'checkIn');
      await expect(
        service.markArrived(TENANT, USER, 'a1'),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'ALREADY_ARRIVED' },
      });
      expect(checkIn).not.toHaveBeenCalled();
    });

    it('skip requires an arrived patient', async () => {
      loadToday();
      entries.findOne.mockResolvedValueOnce(null);
      await expect(
        service.markSkipped(TENANT, USER, 'a1'),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'NOT_ARRIVED' },
      });
    });

    it('skip of an arrived patient delegates to the existing skip transition', async () => {
      loadToday();
      entries.findOne.mockResolvedValueOnce({
        id: 'qe1',
        state: QueueState.WAITING,
      });
      const skip = jest
        .spyOn(service, 'skip')
        .mockResolvedValueOnce({ id: 'qe1' } as any);
      await service.markSkipped(TENANT, USER, 'a1');
      expect(skip).toHaveBeenCalledWith(TENANT, USER, 'qe1');
    });

    it('absent with NO entry records NO_SHOW on the appointment once', async () => {
      loadToday();
      entries.findOne.mockResolvedValueOnce(null);
      const res = await service.markAbsent(TENANT, USER, 'a1');
      expect(appts.changeStatus).toHaveBeenCalledTimes(1);
      expect(appts.changeStatus).toHaveBeenCalledWith(
        TENANT,
        USER,
        'a1',
        expect.objectContaining({ status: AppointmentStatus.NO_SHOW }),
      );
      expect(res.attendance).toBe(QueueState.NO_SHOW);
    });

    it('absent on an already-absent patient is a clean 409 and writes nothing', async () => {
      loadToday({ status: AppointmentStatus.NO_SHOW });
      await expect(
        service.markAbsent(TENANT, USER, 'a1'),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'ALREADY_ABSENT' },
      });
      expect(appts.changeStatus).not.toHaveBeenCalled();
    });

    it('absent with a live entry goes through the existing no-show (single changeStatus)', async () => {
      loadToday();
      entries.findOne.mockResolvedValueOnce({
        id: 'qe1',
        state: QueueState.SKIPPED,
      });
      const noShow = jest
        .spyOn(service, 'noShow')
        .mockResolvedValueOnce({ id: 'qe1' } as any);
      await service.markAbsent(TENANT, USER, 'a1');
      expect(noShow).toHaveBeenCalledWith(TENANT, USER, 'qe1');
      expect(appts.changeStatus).not.toHaveBeenCalled();
    });
  });
  describe('reschedule + day-close sweep', () => {
    const qb = () => {
      const b: any = {};
      for (const m of ['update', 'set', 'where']) b[m] = jest.fn(() => b);
      b.execute = jest.fn(async () => ({ affected: 1 }));
      return b;
    };

    it('closes a live entry left on the OLD day, judged by the branch-local NEW day', async () => {
      const b = qb();
      entries.createQueryBuilder.mockReturnValueOnce(b);
      appointments.findOne.mockResolvedValueOnce(
        appt('a1', new Date(), { branch: { id: BRANCH, timezone: 'Asia/Riyadh' } }),
      );

      // 22:30Z on the 10th is already the 11th in Riyadh (UTC+3).
      await service.closeEntryForRescheduledAppointment(
        TENANT,
        'a1',
        new Date('2026-11-10T22:30:00Z'),
      );

      const [sql, params] = b.where.mock.calls[0];
      expect(sql).toContain('business_date <> :newDay');
      expect(sql).toContain('state NOT IN (:...terminal)');
      expect(params).toMatchObject({
        tenantId: TENANT,
        appointmentId: 'a1',
        newDay: '2026-11-11',
      });
      expect(b.set).toHaveBeenCalledWith(
        expect.objectContaining({ state: QueueState.CANCELLED }),
      );
    });

    it('is a no-op for an unknown appointment', async () => {
      appointments.findOne.mockResolvedValueOnce(null);
      await service.closeEntryForRescheduledAppointment(TENANT, 'x', new Date());
      expect(entries.createQueryBuilder).not.toHaveBeenCalled();
    });

    it("the day-close sweep compares each entry to ITS branch's local date, not CURRENT_DATE", async () => {
      const b = qb();
      entries.createQueryBuilder.mockReturnValueOnce(b);

      const res = await service.closeUnresolvedEntries();

      const [sql] = b.where.mock.calls[0];
      expect(sql).not.toContain('CURRENT_DATE');
      expect(sql).toContain('AT TIME ZONE');
      expect(sql).toContain('FROM branches');
      expect(sql).toContain('business_date <');
      expect(res).toEqual({ closed: 1 });
    });
  });
});
