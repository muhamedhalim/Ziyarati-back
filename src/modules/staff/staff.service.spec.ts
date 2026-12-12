import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { StaffService } from './staff.service';
import { EmailService } from '../email/email.service';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { StaffService as StaffServiceEntity } from '../../entities/Staff/StaffService';
import { StaffServiceCategory } from '../../entities/Staff/StaffServiceCategory';
import { ServiceCategory } from '../../entities/Services/ServiceCategory';
import { BranchUser } from '../../entities/Multi Branch/BranchUser';
import { StaffSchedule } from '../../entities/Staff/StaffSchedule';
import { User } from '../../entities/Auth&RBAC/User';
import { UserRole } from '../../entities/Auth&RBAC/UserRole';
import { AuditLog } from '../../entities/Auth&RBAC/AuditLog';
import { Service } from '../../entities/Services/Service';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { AppError, ErrorCode } from '../../common/errors';
import { AuthService } from '../auth/auth.service';
import { RolesService } from '../auth/roles.service';
import { StorageService } from '../storage/storage.service';
import { UsageService } from '../subscription-billing/usage.service';
import {
  CUSTOM_ROLE_SENTINEL,
  PERMISSION,
  ROLE,
} from '../../rbac/rbac.constants';
import {
  createMockRepository,
  createMockQueryBuilder,
  createMockEntityManager,
  createMockDataSource,
  MockRepository,
  MockDataSource,
  MockEntityManager,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';

describe('StaffService', () => {
  let service: StaffService;
  let events: { emit: jest.Mock };
  let staff: MockRepository;
  let staffServices: MockRepository;
  let staffCategories: MockRepository;
  let branchUsers: MockRepository;
  let schedules: MockRepository;
  let users: MockRepository;
  let userRoles: MockRepository;
  let auditLogs: MockRepository;
  let dataSource: MockDataSource;
  let manager: MockEntityManager;
  let authService: {
    createUserWithRole: jest.Mock;
    revokeAllForUser: jest.Mock;
    loginUrl: jest.Mock;
  };
  let email: { sendStaffCredentials: jest.Mock };
  let rolesService: {
    findAssignableForStaff: jest.Mock;
    findAssignableRoleBySlug: jest.Mock;
    assertCatalogueRoleGrantable: jest.Mock;
    findAssignableRolePermissions: jest.Mock;
    findGrantableForCaller: jest.Mock;
    validateCustomPermissions: jest.Mock;
    resolveCustomRole: jest.Mock;
    deleteIfOrphanedCustomRole: jest.Mock;
    listUserRoles: jest.Mock;
    findOne: jest.Mock;
  };
  let storage: {
    assertKeyBelongsToTenant: jest.Mock;
    assertAvatarKey: jest.Mock;
    isAvatarKey: jest.Mock;
    getSignedDownloadUrl: jest.Mock;
    deleteObject: jest.Mock;
  };
  let usage: {
    assertCountWithinLimit: jest.Mock;
    assertUserSeatWithinLimit: jest.Mock;
  };

  beforeEach(async () => {
    staff = createMockRepository();
    staffServices = createMockRepository();
    staffCategories = createMockRepository();
    branchUsers = createMockRepository();
    schedules = createMockRepository();
    users = createMockRepository();
    userRoles = createMockRepository();
    auditLogs = createMockRepository();
    manager = createMockEntityManager();
    dataSource = createMockDataSource(manager);
    authService = {
      createUserWithRole: jest.fn(),
      revokeAllForUser: jest.fn().mockResolvedValue(undefined),
      loginUrl: jest.fn().mockReturnValue('https://app.test/auth/login'),
    };
    email = { sendStaffCredentials: jest.fn().mockResolvedValue(undefined) };
    rolesService = {
      findAssignableForStaff: jest.fn().mockResolvedValue([]),
      assertCatalogueRoleGrantable: jest.fn().mockResolvedValue(undefined),
      findAssignableRoleBySlug: jest.fn().mockResolvedValue({
        id: 'role-receptionist',
        slug: ROLE.RECEPTIONIST,
        name: 'Receptionist',
      }),
      findAssignableRolePermissions: jest.fn().mockResolvedValue([]),
      findGrantableForCaller: jest.fn().mockResolvedValue([]),
      validateCustomPermissions: jest.fn(),
      resolveCustomRole: jest.fn(),
      deleteIfOrphanedCustomRole: jest.fn().mockResolvedValue(undefined),
      listUserRoles: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
    };
    usage = {
      assertCountWithinLimit: jest.fn().mockResolvedValue(undefined),
      assertUserSeatWithinLimit: jest.fn().mockResolvedValue(undefined),
    };
    // The avatar-key binding is the behaviour under test (CR-37), so run the REAL implementation
    // over a tenant gate that mirrors the real prefix rule.
    const keyGate = Object.create(StorageService.prototype) as StorageService;
    storage = {
      assertKeyBelongsToTenant: jest.fn(),
      assertAvatarKey: jest.fn((key: string, tenantId: string) =>
        StorageService.prototype.assertAvatarKey.call(keyGate, key, tenantId),
      ),
      isAvatarKey: jest.fn((key: string, tenantId: string) =>
        StorageService.prototype.isAvatarKey.call(keyGate, key, tenantId),
      ),
      getSignedDownloadUrl: jest
        .fn()
        .mockResolvedValue('https://signed.example.com/avatar'),
      deleteObject: jest.fn().mockResolvedValue(undefined),
    };

    events = { emit: jest.fn() };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        StaffService,
        { provide: EventEmitter2, useValue: events },
        {
          provide: getRepositoryToken(StaffServiceCategory),
          useValue: staffCategories,
        },
        { provide: getRepositoryToken(StaffProfile), useValue: staff },
        {
          provide: getRepositoryToken(StaffServiceEntity),
          useValue: staffServices,
        },
        { provide: getRepositoryToken(BranchUser), useValue: branchUsers },
        { provide: getRepositoryToken(StaffSchedule), useValue: schedules },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: getRepositoryToken(UserRole), useValue: userRoles },
        { provide: getRepositoryToken(AuditLog), useValue: auditLogs },
        {
          provide: getRepositoryToken(Service),
          useValue: createMockRepository(),
        },
        {
          provide: getRepositoryToken(Branch),
          useValue: createMockRepository(),
        },
        { provide: DataSource, useValue: dataSource },
        { provide: AuthService, useValue: authService },
        { provide: RolesService, useValue: rolesService },
        { provide: StorageService, useValue: storage },
        { provide: UsageService, useValue: usage },
        { provide: EmailService, useValue: email },
        // Tenant-wide (`branchIds: null`): this suite models owner/manager
        // callers, whose staff-list query branch scoping leaves untouched —
        // so every pre-existing assertion here keeps its original meaning.
        // Branch-restricted behaviour is covered by
        // `branch-manager-scoping.e2e-spec.ts` against real rows.
        {
          provide: BranchScopeService,
          useValue: {
            resolve: jest.fn().mockResolvedValue({ branchIds: null }),
            resolveCurrent: jest.fn().mockResolvedValue({ branchIds: null }),
            isAllowed: () => true,
            assertBranchAllowed: () => undefined,
            branchFilter: () => undefined,
          },
        },
      ],
    }).compile();
    service = moduleRef.get(StaffService);
  });

  afterEach(() => jest.clearAllMocks());

  const repo = (entity: unknown) =>
    manager.getRepository(entity) as unknown as MockRepository;

  describe('findAll', () => {
    it('returns empty when a branch filter matches no users', async () => {
      branchUsers.find.mockResolvedValueOnce([]); // no users in branch
      const res = await service.findAll(TENANT, {
        page: 1,
        limit: 10,
        branchId: 'b1',
      } as any);
      expect(res).toEqual({ data: [], total: 0, page: 1, limit: 10 });
    });

    describe('branch filter: who works at the branch', () => {
      const query = { page: 1, limit: 10, branchId: 'b1' } as any;
      const listedUserIds = () =>
        (
          staff.findAndCount.mock.calls[0][0].where.user.id as {
            value: string[];
          }
        ).value;

      it('includes an unassigned staff member (e.g. the owner) who holds an active shift there', async () => {
        branchUsers.find.mockResolvedValueOnce([{ user: { id: 'u-doctor' } }]);
        schedules.find.mockResolvedValueOnce([
          { staff: { id: 'sp-owner', user: { id: 'u-owner' } } },
        ]);
        staff.findAndCount.mockResolvedValueOnce([[], 0]);

        await service.findAll(TENANT, query);

        expect(listedUserIds().sort()).toEqual(['u-doctor', 'u-owner']);
        // Only ACTIVE shifts at the requested branch, in this tenant, count.
        expect(schedules.find).toHaveBeenCalledWith({
          where: {
            branch: { id: In(['b1']) },
            tenant: { id: TENANT },
            staff: { tenant: { id: TENANT } },
            is_active: true,
          },
          relations: { staff: { user: true } },
        });
      });

      it('de-duplicates someone both assigned and scheduled, and skips removed accounts', async () => {
        branchUsers.find.mockResolvedValueOnce([
          { user: { id: 'u1' } },
          { user: null },
        ]);
        schedules.find.mockResolvedValueOnce([
          { staff: { user: { id: 'u1' } } },
          { staff: null },
          { staff: { user: null } },
        ]);
        staff.findAndCount.mockResolvedValueOnce([[], 0]);

        await service.findAll(TENANT, query);

        expect(listedUserIds()).toEqual(['u1']);
      });

      it('still returns nobody when neither an assignment nor a shift matches', async () => {
        const res = await service.findAll(TENANT, query);
        expect(res).toEqual({ data: [], total: 0, page: 1, limit: 10 });
        expect(staff.findAndCount).not.toHaveBeenCalled();
      });
    });

    describe('role filter with orMedicalProvider', () => {
      const listedUserIds = () =>
        (
          staff.findAndCount.mock.calls[0][0].where.user.id as {
            value: string[];
          }
        ).value;

      it('adds enabled medical providers without the role (the owner) to role=doctor', async () => {
        userRoles.find.mockResolvedValueOnce([
          { user: { id: 'u-doctor' } },
          { user: { id: 'u-legacy-doctor' } },
        ]);
        staff.find.mockResolvedValueOnce([
          { user: { id: 'u-doctor' } },
          { user: { id: 'u-owner' } },
          { user: null },
        ]);
        staff.findAndCount.mockResolvedValueOnce([[], 0]);

        await service.findAll(TENANT, {
          page: 1,
          limit: 10,
          role: 'doctor',
          orMedicalProvider: 'true',
        } as any);

        expect(staff.find).toHaveBeenCalledWith({
          where: { tenant: { id: TENANT }, is_medical_provider: true },
          relations: { user: true },
        });
        expect(listedUserIds()).toEqual([
          'u-doctor',
          'u-legacy-doctor',
          'u-owner',
        ]);
      });

      it('keeps role=doctor alone unchanged (no provider lookup)', async () => {
        userRoles.find.mockResolvedValueOnce([{ user: { id: 'u-doctor' } }]);
        staff.findAndCount.mockResolvedValueOnce([[], 0]);

        await service.findAll(TENANT, {
          page: 1,
          limit: 10,
          role: 'doctor',
        } as any);

        expect(staff.find).not.toHaveBeenCalled();
        expect(listedUserIds()).toEqual(['u-doctor']);
      });

      it('still ANDs with the branch filter', async () => {
        branchUsers.find.mockResolvedValueOnce([{ user: { id: 'u-doctor' } }]);
        schedules.find.mockResolvedValueOnce([
          { staff: { user: { id: 'u-owner' } } },
        ]);
        userRoles.find.mockResolvedValueOnce([
          { user: { id: 'u-doctor' } },
          { user: { id: 'u-doctor-elsewhere' } },
        ]);
        staff.find.mockResolvedValueOnce([
          { user: { id: 'u-owner' } },
          { user: { id: 'u-owner-elsewhere' } },
        ]);
        staff.findAndCount.mockResolvedValueOnce([[], 0]);

        await service.findAll(TENANT, {
          page: 1,
          limit: 10,
          branchId: 'b1',
          role: 'doctor',
          orMedicalProvider: 'true',
        } as any);

        expect(listedUserIds().sort()).toEqual(['u-doctor', 'u-owner']);
      });
    });

    it('lists staff with search + availability filters', async () => {
      staff.findAndCount.mockResolvedValueOnce([[{ id: 'staff-1' }], 1]);
      const res = await service.findAll(TENANT, {
        page: 1,
        limit: 10,
        search: 'dr',
        isAvailable: 'true',
      } as any);
      expect(res.total).toBe(1);
    });

    describe('bookable filter (appointment Employee picker)', () => {
      const query = { page: 1, limit: 10, bookable: 'true' } as any;
      let providerQuery: jest.Mock;
      beforeEach(() => {
        providerQuery = jest.fn().mockResolvedValue([{ id: 'staff-1' }]);
        (staff as any).manager = { query: providerQuery };
      });

      it('narrows the tenant list to the ids the shared eligibility rule returns', async () => {
        staff.findAndCount.mockResolvedValueOnce([[{ id: 'staff-1' }], 1]);

        await service.findAll(TENANT, query);

        const [sql, params] = providerQuery.mock.calls[0];
        expect(sql).toContain('sp.is_medical_provider = true');
        expect(sql).toContain("pe_r.slug IN ('branch_manager', 'nurse')");
        expect(sql).not.toContain('pc_s');
        expect(params).toEqual([TENANT]);
        const staffQuery = staff.findAndCount.mock.calls[0][0];
        expect(staffQuery.where.id).toEqual(In(['staff-1']));
        expect(staffQuery.where.tenant).toEqual({ id: TENANT });
      });

      it('applies the service and classification filters, even without bookable=true', async () => {
        staff.findAndCount.mockResolvedValueOnce([[{ id: 'staff-1' }], 1]);

        await service.findAll(TENANT, {
          page: 1,
          limit: 10,
          serviceIds: ['svc-1', 'svc-2'],
          categoryId: 'cat-1',
        } as any);

        const [sql, params] = providerQuery.mock.calls[0];
        expect(sql).toContain('ANY($2::uuid[])');
        expect(sql).toContain('pf_x.id = $3::uuid');
        expect(params).toEqual([TENANT, ['svc-1', 'svc-2'], 'cat-1']);
      });

      it('returns an empty page without querying staff when nobody qualifies', async () => {
        providerQuery.mockResolvedValueOnce([]);
        const res = await service.findAll(TENANT, query);
        expect(res).toEqual({ data: [], total: 0, page: 1, limit: 10 });
        expect(staff.findAndCount).not.toHaveBeenCalled();
      });

      it('still ANDs with an explicit role', async () => {
        userRoles.find.mockResolvedValueOnce([{ user: { id: 'u-nurse' } }]);
        staff.findAndCount.mockResolvedValueOnce([[{ id: 'staff-1' }], 1]);
        await service.findAll(TENANT, { ...query, role: ROLE.NURSE });
        expect(userRoles.find.mock.calls[0][0].where.role.slug).toBe(ROLE.NURSE);
        const staffQuery = staff.findAndCount.mock.calls[0][0];
        expect(staffQuery.where.user).toEqual({ id: In(['u-nurse']) });
        expect(staffQuery.where.id).toEqual(In(['staff-1']));
      });

      it('leaves the unfiltered list untouched when bookable is absent or false', async () => {
        staff.findAndCount.mockResolvedValue([[{ id: 'staff-1' }], 1]);
        await service.findAll(TENANT, { page: 1, limit: 10 } as any);
        await service.findAll(TENANT, {
          page: 1,
          limit: 10,
          bookable: 'false',
        } as any);
        expect(userRoles.find).not.toHaveBeenCalled();
      });
    });
  });

  describe('findOne / update / setAvailability / remove', () => {
    it('findOne throws for an unknown staff member', async () => {
      staff.findOne.mockResolvedValueOnce(null);
      await expect(service.findOne(TENANT, 'x')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    });

    it('update saves changed fields', async () => {
      staff.findOne.mockResolvedValue({ id: 'staff-1', bio: 'Old' });
      await service.update(TENANT, 'staff-1', { bio: 'New' } as any);
      expect(staff.save).toHaveBeenCalledWith(
        expect.objectContaining({ bio: 'New' }),
      );
    });

    it('setAvailability toggles bookability', async () => {
      staff.findOne.mockResolvedValue({
        id: 'staff-1',
        is_available_for_booking: true,
      });
      await service.setAvailability(TENANT, 'staff-1', false);
      expect(staff.save).toHaveBeenCalledWith(
        expect.objectContaining({ is_available_for_booking: false }),
      );
      expect(events.emit).toHaveBeenCalledWith('clinic.staff_changed', {
        tenantId: TENANT,
        id: 'staff-1',
      });
    });

    it('remove soft-removes the profile AND its user account, then revokes sessions', async () => {
      staff.findOne.mockResolvedValueOnce({
        id: 'staff-1',
        user: { id: 'user-1' },
      });
      await service.remove(TENANT, 'staff-1');
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(repo(StaffProfile).softRemove).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'staff-1' }),
      );
      expect(repo(User).softDelete).toHaveBeenCalledWith({ id: 'user-1' });
      expect(authService.revokeAllForUser).toHaveBeenCalledWith('user-1');
    });

    it('remove of a profile with no linked account only removes the profile', async () => {
      staff.findOne.mockResolvedValueOnce({ id: 'staff-2' });
      await service.remove(TENANT, 'staff-2');
      expect(repo(StaffProfile).softRemove).toHaveBeenCalled();
      expect(repo(User).softDelete).not.toHaveBeenCalled();
      expect(authService.revokeAllForUser).not.toHaveBeenCalled();
    });

    it('refuses to remove the caller’s own account', async () => {
      staff.findOne.mockResolvedValueOnce({
        id: 'staff-1',
        user: { id: 'user-1' },
      });
      await expect(
        service.remove(TENANT, 'staff-1', 'user-1'),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it.each([
      [0, true],
      [1, false],
    ])(
      'with %i other active owner(s), removing an owner is refused: %s',
      async (others, refused) => {
        staff.findOne.mockResolvedValueOnce({
          id: 'staff-1',
          user: { id: 'user-1' },
        });
        rolesService.listUserRoles.mockResolvedValueOnce([{ slug: 'owner' }]);
        userRoles.count.mockResolvedValueOnce(others);
        const removal = service.remove(TENANT, 'staff-1', 'someone-else');
        if (refused) {
          await expect(removal).rejects.toMatchObject({
            code: ErrorCode.CONFLICT,
          });
          expect(dataSource.transaction).not.toHaveBeenCalled();
        } else {
          await removal;
          expect(dataSource.transaction).toHaveBeenCalledTimes(1);
        }
      },
    );

    // max_users lifecycle: the seat check counts LIVE users (soft-deleted
    // rows excluded, exactly like TypeORM's @DeleteDateColumn filtering). The
    // in-memory table below is shared by creation, removal and the seat check,
    // so it only passes if remove() actually releases the seat.
    describe('max_users seat lifecycle', () => {
      const LIMIT = 2;
      let table: { id: string; deleted: boolean }[];
      const live = () => table.filter((u) => !u.deleted).length;
      const newDto = (n: number) =>
        ({ email: `s${n}@clinic.com`, fullName: `S ${n}`, title: 'N' }) as any;

      beforeEach(() => {
        table = [];
        usage.assertUserSeatWithinLimit.mockImplementation(async () => {
          const current = live();
          if (current + 1 > LIMIT) {
            throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
              message: `Plan limit reached for max_users (${current}/${LIMIT})`,
            });
          }
        });
        authService.createUserWithRole.mockImplementation(async () => {
          const row = { id: `u-${table.length + 1}`, deleted: false };
          table.push(row);
          return { id: row.id };
        });
        repo(StaffProfile).create.mockImplementation((v: unknown) => v);
        repo(StaffProfile).save.mockResolvedValue({ id: 'p' });
        manager.save.mockResolvedValue({ id: 'p' });
        repo(User).softDelete.mockImplementation(
          async ({ id }: { id: string }) => {
            const row = table.find((u) => u.id === id)!;
            row.deleted = true;
          },
        );
        staff.findOne.mockImplementation(async (opts: any) =>
          opts?.where?.id
            ? { id: opts.where.id, user: { id: opts.where.id } }
            : { id: 'p' },
        );
      });

      it('creates up to the limit, rejects the next, frees a seat on delete, then admits a new member; deleted users are not counted', async () => {
        await service.createWithNewUser(TENANT, newDto(1));
        await service.createWithNewUser(TENANT, newDto(2));
        expect(live()).toBe(LIMIT);

        await expect(
          service.createWithNewUser(TENANT, newDto(3)),
        ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
        expect(table).toHaveLength(LIMIT);

        await service.remove(TENANT, 'u-1');
        // The deleted row still exists physically but no longer counts.
        expect(table).toHaveLength(LIMIT);
        expect(live()).toBe(LIMIT - 1);

        await expect(
          service.createWithNewUser(TENANT, newDto(3)),
        ).resolves.toBeDefined();
        expect(live()).toBe(LIMIT);
        expect(table.filter((u) => u.deleted).map((u) => u.id)).toEqual([
          'u-1',
        ]);
      });
    });
  });

  describe('avatar handling', () => {
    it('findOne resolves a signed URL when avatar_storage_key is set', async () => {
      staff.findOne.mockResolvedValueOnce({
        id: 'staff-1',
        avatar_storage_key: 't1/staff-avatar/x.jpg',
      });
      const result = await service.findOne(TENANT, 'staff-1');
      expect(storage.getSignedDownloadUrl).toHaveBeenCalledWith(
        't1/staff-avatar/x.jpg',
        TENANT,
      );
      expect(result.avatar_url).toBe('https://signed.example.com/avatar');
    });

    it('findOne leaves avatar_url untouched when there is no storage key', async () => {
      staff.findOne.mockResolvedValueOnce({
        id: 'staff-1',
        avatar_url: 'https://legacy.example.com/a.png',
      });
      const result = await service.findOne(TENANT, 'staff-1');
      expect(storage.getSignedDownloadUrl).not.toHaveBeenCalled();
      expect(result.avatar_url).toBe('https://legacy.example.com/a.png');
    });

    it('createWithNewUser validates the uploaded key belongs to the tenant', async () => {
      users.findOne.mockResolvedValueOnce(null);
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-1',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-1' });

      await service.createWithNewUser(TENANT, {
        email: 'new.staff@clinic.com',
        fullName: 'New Staff',
        avatarStorageKey: `${TENANT}/staff_avatar/x.jpg`,
      } as any);

      expect(storage.assertAvatarKey).toHaveBeenCalledWith(
        `${TENANT}/staff_avatar/x.jpg`,
        TENANT,
      );
    });

    it('createWithNewUser refuses a non-avatar key under the tenant prefix (CR-37)', async () => {
      await expect(
        service.createWithNewUser(TENANT, {
          email: 'new.staff@clinic.com',
          fullName: 'New Staff',
          avatarStorageKey: `${TENANT}/customer_files/patient-scan.pdf`,
        } as any),
      ).rejects.toMatchObject({ code: expect.anything() });
      expect(authService.createUserWithRole).not.toHaveBeenCalled();
    });

    it('update replaces the avatar and best-effort deletes the old object', async () => {
      staff.findOne
        .mockResolvedValueOnce({
          id: 'staff-1',
          avatar_storage_key: `${TENANT}/staff_avatar/old-key.jpg`,
        }) // initial load
        .mockResolvedValueOnce({
          id: 'staff-1',
          avatar_storage_key: `${TENANT}/staff_avatar/new-key.jpg`,
        }); // reload

      await service.update(TENANT, 'staff-1', {
        avatarStorageKey: `${TENANT}/staff_avatar/new-key.jpg`,
      } as any);

      expect(storage.assertAvatarKey).toHaveBeenCalledWith(
        `${TENANT}/staff_avatar/new-key.jpg`,
        TENANT,
      );
      expect(staff.save).toHaveBeenCalledWith(
        expect.objectContaining({
          avatar_storage_key: `${TENANT}/staff_avatar/new-key.jpg`,
        }),
      );
      expect(storage.deleteObject).toHaveBeenCalledWith(
        `${TENANT}/staff_avatar/old-key.jpg`,
        TENANT,
      );
    });

    it('update refuses to point the avatar at a non-avatar object and saves nothing (CR-37)', async () => {
      staff.findOne.mockResolvedValueOnce({
        id: 'staff-1',
        avatar_storage_key: `${TENANT}/staff_avatar/old-key.jpg`,
      });

      await expect(
        service.update(TENANT, 'staff-1', {
          avatarStorageKey: `${TENANT}/customer_files/patient-scan.pdf`,
        } as any),
      ).rejects.toBeDefined();
      await expect(
        service.update(TENANT, 'staff-1', {
          avatarStorageKey: 'OTHER-TENANT/staff_avatar/x.jpg',
        } as any),
      ).rejects.toBeDefined();
      expect(staff.save).not.toHaveBeenCalled();
      expect(storage.deleteObject).not.toHaveBeenCalled();
    });

    it('replacing a legacy non-avatar key never deletes that object (CR-37)', async () => {
      staff.findOne
        .mockResolvedValueOnce({
          id: 'staff-1',
          avatar_storage_key: `${TENANT}/customer_files/patient-scan.pdf`,
        })
        .mockResolvedValueOnce({ id: 'staff-1', avatar_storage_key: null });

      await service.update(TENANT, 'staff-1', {
        avatarStorageKey: null,
      } as any);

      expect(staff.save).toHaveBeenCalledWith(
        expect.objectContaining({ avatar_storage_key: null }),
      );
      expect(storage.deleteObject).not.toHaveBeenCalled();
    });

    it('update(null) removes the avatar and best-effort deletes the old object', async () => {
      staff.findOne
        .mockResolvedValueOnce({
          id: 'staff-1',
          avatar_storage_key: `${TENANT}/staff_avatar/old-key.jpg`,
        })
        .mockResolvedValueOnce({ id: 'staff-1', avatar_storage_key: null });

      await service.update(TENANT, 'staff-1', {
        avatarStorageKey: null,
      } as any);

      // Must be an explicit `null`, NOT `undefined` — TypeORM's save() skips
      // `undefined` properties on UPDATE, which would silently fail to clear
      // the column (the actual bug this test guards against).
      expect(staff.save).toHaveBeenCalledWith(
        expect.objectContaining({ avatar_storage_key: null }),
      );
      expect(storage.deleteObject).toHaveBeenCalledWith(
        `${TENANT}/staff_avatar/old-key.jpg`,
        TENANT,
      );
    });

    it('update leaves the avatar untouched when avatarStorageKey is omitted', async () => {
      staff.findOne.mockResolvedValue({
        id: 'staff-1',
        avatar_storage_key: 'kept-key.jpg',
      });

      await service.update(TENANT, 'staff-1', { bio: 'New' } as any);

      expect(storage.assertAvatarKey).not.toHaveBeenCalled();
      expect(storage.deleteObject).not.toHaveBeenCalled();
    });

    it('never persists a resolved signed URL back into avatar_url (regression)', async () => {
      // Regression guard: `update`/`setAvailability` must load the profile
      // WITHOUT resolving its avatar (loadProfile), not via `findOne` (which
      // mutates avatar_url into a signed URL) — otherwise that presentation-
      // only value gets written to the DB on save. A real repository returns
      // a FRESH object per call, so each mock call gets its own object too
      // (a shared `mockResolvedValue` object would falsely cross-contaminate
      // between the pre-save load and the post-save response resolution).
      staff.findOne
        .mockResolvedValueOnce({
          id: 'staff-1',
          avatar_storage_key: 'kept-key.jpg',
        }) // loadProfile (update)
        .mockResolvedValueOnce({
          id: 'staff-1',
          avatar_storage_key: 'kept-key.jpg',
        }); // findOne (update's response)

      await service.update(TENANT, 'staff-1', { bio: 'New' } as any);
      expect(storage.getSignedDownloadUrl).toHaveBeenCalledTimes(1);

      const updateSavedArg = staff.save.mock.calls.at(-1)?.[0];
      expect(updateSavedArg.avatar_url).toBeUndefined();

      storage.getSignedDownloadUrl.mockClear();
      staff.save.mockClear();
      staff.findOne
        .mockResolvedValueOnce({
          id: 'staff-1',
          avatar_storage_key: 'kept-key.jpg',
        }) // loadProfile (setAvailability)
        .mockResolvedValueOnce({
          id: 'staff-1',
          avatar_storage_key: 'kept-key.jpg',
        }); // findOne (response)

      await service.setAvailability(TENANT, 'staff-1', false);
      expect(storage.getSignedDownloadUrl).toHaveBeenCalledTimes(1);

      const availabilitySavedArg = staff.save.mock.calls.at(-1)?.[0];
      expect(availabilitySavedArg.avatar_url).toBeUndefined();
    });
  });

  describe('assignServices', () => {
    /** Program the next "which of these ids are offerable?" query. */
    const offerable = (...ids: string[]) =>
      repo(Service).createQueryBuilder.mockReturnValueOnce(
        (() => {
          const qb = createMockQueryBuilder();
          qb.getRawMany.mockResolvedValueOnce(ids.map((id) => ({ id })));
          return qb;
        })(),
      );

    it('replaces qualified services after validating them', async () => {
      staff.findOne.mockResolvedValue({ id: 'staff-1' });
      repo(Service).find.mockResolvedValueOnce([{ id: 'svc1' }]);
      offerable('svc1'); // category is selected
      repo(StaffServiceEntity).find.mockResolvedValueOnce([]); // nothing assigned yet
      await service.assignServices(TENANT, 'staff-1', {
        serviceIds: ['svc1'],
      } as any);
      expect(repo(StaffServiceEntity).save).toHaveBeenCalled();
    });

    it('rejects inactive/foreign services with 422', async () => {
      staff.findOne.mockResolvedValue({ id: 'staff-1' });
      repo(Service).find.mockResolvedValueOnce([]); // none valid
      await expect(
        service.assignServices(TENANT, 'staff-1', {
          serviceIds: ['svc1'],
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    });

    it('rejects a service whose category is NOT selected (422, backend-enforced) and writes nothing', async () => {
      staff.findOne.mockResolvedValue({ id: 'staff-1' });
      repo(Service).find.mockResolvedValueOnce([{ id: 'svc1' }, { id: 'svc2' }]);
      offerable('svc1'); // svc2 sits in a deselected category
      await expect(
        service.assignServices(TENANT, 'staff-1', {
          serviceIds: ['svc1', 'svc2'],
        } as any),
      ).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
        publicContext: { reason: 'CATEGORY_NOT_SELECTED', serviceIds: ['svc2'] },
      });
      expect(repo(StaffServiceEntity).save).not.toHaveBeenCalled();
      expect(repo(StaffServiceEntity).remove).not.toHaveBeenCalled();
    });

    it('replaces offerable assignments but KEEPS a legacy one hidden by a deselected category', async () => {
      staff.findOne.mockResolvedValue({ id: 'staff-1' });
      repo(Service).find.mockResolvedValueOnce([{ id: 'svc1' }]);
      offerable('svc1'); // validation of the new set
      const visible = { service: { id: 'old-visible', is_active: true } };
      const hidden = { service: { id: 'old-hidden', is_active: true } };
      repo(StaffServiceEntity).find.mockResolvedValueOnce([visible, hidden]);
      offerable('old-visible'); // old-hidden's category is deselected
      await service.assignServices(TENANT, 'staff-1', {
        serviceIds: ['svc1'],
      } as any);
      expect(repo(StaffServiceEntity).remove).toHaveBeenCalledWith([visible]);
      expect(repo(StaffServiceEntity).save).toHaveBeenCalled();
    });
  });

  describe('listServices', () => {
    it('hides assigned services whose category is no longer selected', async () => {
      staff.findOne.mockResolvedValue({ id: 'staff-1' });
      staffServices.find.mockResolvedValueOnce([
        { service: { id: 'keep' } },
        { service: { id: 'stale' } },
      ]);
      const qb = createMockQueryBuilder();
      qb.getRawMany.mockResolvedValueOnce([{ id: 'keep' }]);
      manager.getRepository.mockReturnValue({
        createQueryBuilder: jest.fn(() => qb),
      } as never);
      const out = await service.listServices(TENANT, 'staff-1');
      expect(out.map((r: any) => r.service.id)).toEqual(['keep']);
    });
  });

  describe('assignBranches', () => {
    it('rejects a primaryBranchId not in branchIds', async () => {
      staff.findOne.mockResolvedValueOnce({
        id: 'staff-1',
        user: { id: 'u1' },
      });
      await expect(
        service.assignBranches(TENANT, 'staff-1', {
          branchIds: ['b1'],
          primaryBranchId: 'b2',
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
    });

    it('rejects branches not in the clinic with 422', async () => {
      staff.findOne.mockResolvedValueOnce({
        id: 'staff-1',
        user: { id: 'u1' },
      });
      repo(Branch).find.mockResolvedValueOnce([]); // none valid
      await expect(
        service.assignBranches(TENANT, 'staff-1', { branchIds: ['b1'] } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    });

    it('replaces branch assignments and returns the new list', async () => {
      staff.findOne.mockResolvedValue({ id: 'staff-1', user: { id: 'u1' } });
      repo(Branch).find.mockResolvedValueOnce([{ id: 'b1' }]);
      branchUsers.find.mockResolvedValueOnce([{ id: 'bu1' }]);
      const res = await service.assignBranches(TENANT, 'staff-1', {
        branchIds: ['b1'],
      } as any);
      expect(repo(BranchUser).delete).toHaveBeenCalled();
      expect(res).toEqual([{ id: 'bu1' }]);
    });
  });

  describe('createWithNewUser', () => {
    const dto = {
      email: 'New.Staff@Clinic.com',
      fullName: 'New Staff',
      bookingBufferMinutes: 15,
    } as any;

    it('rejects a privileged role (delegates to RolesService, which throws FORBIDDEN)', async () => {
      rolesService.findAssignableRoleBySlug.mockRejectedValueOnce(
        new AppError(ErrorCode.FORBIDDEN, {
          message: 'Role "owner" cannot be assigned to staff',
        }),
      );

      await expect(
        service.createWithNewUser(TENANT, {
          ...dto,
          roleSlug: ROLE.OWNER,
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(rolesService.findAssignableRoleBySlug).toHaveBeenCalledWith(
        ROLE.OWNER,
        TENANT,
      );
    });

    it('rejects a primaryBranchId not in branchIds', async () => {
      await expect(
        service.createWithNewUser(TENANT, {
          ...dto,
          branchIds: ['b1'],
          primaryBranchId: 'b2',
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
    });

    // D7 — email uniqueness is enforced globally inside
    // AuthService.createUserWithRole (the shared chokepoint), not by a
    // tenant-scoped pre-check in StaffService anymore. AuthService is a full
    // test double here, so this proves createWithNewUser PROPAGATES that
    // rejection correctly rather than swallowing or re-wrapping it.
    it('propagates EMAIL_ALREADY_EXISTS from the AuthService.createUserWithRole chokepoint', async () => {
      users.findOne.mockResolvedValueOnce(null);
      authService.createUserWithRole.mockRejectedValueOnce(
        new AppError(ErrorCode.EMAIL_ALREADY_EXISTS),
      );

      await expect(
        service.createWithNewUser(TENANT, dto),
      ).rejects.toMatchObject({
        code: ErrorCode.EMAIL_ALREADY_EXISTS,
      });
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      // Account creation never committed — no credentials to email.
      expect(email.sendStaffCredentials).not.toHaveBeenCalled();
    });

    // FND-007: the seat-cap check now runs atomically INSIDE the transaction
    // (tenant-row lock — see UsageService.assertUserSeatWithinLimit), first
    // thing, before role resolution — `dataSource.transaction` IS invoked,
    // its callback just fails immediately.
    it('propagates the plan user-limit failure from UsageService', async () => {
      users.findOne.mockResolvedValueOnce(null);
      usage.assertUserSeatWithinLimit.mockRejectedValueOnce(
        new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'user limit reached',
        }),
      );

      await expect(
        service.createWithNewUser(TENANT, dto),
      ).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
      expect(authService.createUserWithRole).not.toHaveBeenCalled();
      expect(email.sendStaffCredentials).not.toHaveBeenCalled();
    });

    it('creates the user, role and profile atomically and returns a one-time temporary password', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(2);
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-1',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-1' });

      const result = await service.createWithNewUser(TENANT, dto);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      // FND-007: atomic, inside the transaction, before role resolution.
      expect(usage.assertUserSeatWithinLimit).toHaveBeenCalledWith(
        TENANT,
        manager,
      );
      expect(rolesService.findAssignableRoleBySlug).toHaveBeenCalledWith(
        ROLE.RECEPTIONIST,
        TENANT,
      );
      expect(authService.createUserWithRole).toHaveBeenCalledWith(
        manager,
        expect.objectContaining({
          email: 'new.staff@clinic.com',
          fullName: 'New Staff',
        }),
        {
          id: 'role-receptionist',
          slug: ROLE.RECEPTIONIST,
          name: 'Receptionist',
        },
        TENANT,
      );
      expect(result.profile).toMatchObject({ id: 'staff-1' });
      expect(typeof result.temporaryPassword).toBe('string');
      expect(result.temporaryPassword.length).toBeGreaterThanOrEqual(8);
    });

    it('emails the temporary password and login link after the transaction commits', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-8',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-8' });

      const result = await service.createWithNewUser(TENANT, dto);

      expect(email.sendStaffCredentials).toHaveBeenCalledTimes(1);
      expect(email.sendStaffCredentials).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'new.staff@clinic.com',
          name: 'New Staff',
          role: 'Receptionist',
          temporaryPassword: result.temporaryPassword,
          loginUrl: 'https://app.test/auth/login',
          tenantId: TENANT,
          userId: 'new-user-8',
        }),
      );
    });

    it('logs and swallows a credentials-email delivery failure without leaking the password (best-effort, matches the UI which already showed it once)', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-9',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-9' });
      email.sendStaffCredentials.mockRejectedValueOnce(
        new Error('provider unreachable'),
      );
      const warnSpy = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);

      const result = await service.createWithNewUser(TENANT, dto);

      expect(result.profile).toMatchObject({ id: 'staff-9' });
      expect(typeof result.temporaryPassword).toBe('string');
      const loggedMessages = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(loggedMessages.some((m) => m.includes('new-user-9'))).toBe(true);
      expect(
        loggedMessages.some((m) => m.includes(result.temporaryPassword)),
      ).toBe(false);
      warnSpy.mockRestore();
    });

    it('validates and assigns branches within the same transaction', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-2',
      });
      repo(Branch).find.mockResolvedValueOnce([{ id: 'b1' }]);
      staff.findOne.mockResolvedValueOnce({ id: 'staff-2' });

      await service.createWithNewUser(TENANT, {
        ...dto,
        branchIds: ['b1'],
      } as any);

      expect(repo(BranchUser).save).toHaveBeenCalled();
    });

    it('rejects a branch that does not belong to the clinic', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-3',
      });
      repo(Branch).find.mockResolvedValueOnce([]);

      await expect(
        service.createWithNewUser(TENANT, { ...dto, branchIds: ['b1'] } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    });

    it('creates a doctor via the normal catalogue-role path (no special-casing)', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce({
        id: 'role-doctor',
        slug: ROLE.DOCTOR,
        name: 'Doctor',
      });
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-4',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-4' });
      repo(ServiceCategory).find.mockResolvedValue([
        { id: 'cat-1', is_active: true },
      ]);
      repo(StaffServiceCategory).find.mockResolvedValue([]);

      await service.createWithNewUser(TENANT, {
        ...dto,
        roleSlug: ROLE.DOCTOR,
        professionalTitle: 'CONSULTANT',
        classificationIds: ['cat-1'],
      } as any);

      expect(rolesService.findAssignableRoleBySlug).toHaveBeenCalledWith(
        ROLE.DOCTOR,
        TENANT,
      );
      expect(rolesService.resolveCustomRole).not.toHaveBeenCalled();
    });

    // A custom role synthesized for one staff member is a normal, PERSISTED,
    // reusable Role row — a later hire can be assigned that SAME row by slug
    // (the ordinary catalogue path, not "other"). Its `name` still embeds the
    // FIRST person's full name ("Custom — Alice Smith"), so this must not
    // leak into the second hire's credentials email either, even though
    // `roleSlug !== CUSTOM_ROLE_SENTINEL` for this request.
    it('omits the role from the credentials email when a REUSED persisted custom role is assigned via the normal catalogue path', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce({
        id: 'role-custom-1',
        slug: 'custom-abc',
        name: 'Custom — Alice Smith',
      });
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-11',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-11' });

      await service.createWithNewUser(TENANT, {
        ...dto,
        roleSlug: 'custom-abc',
      } as any);

      expect(rolesService.resolveCustomRole).not.toHaveBeenCalled();
      expect(email.sendStaffCredentials).toHaveBeenCalledWith(
        expect.objectContaining({ role: undefined }),
      );
    });

    it('"other": validates permissions up front, then synthesizes the custom role INSIDE the transaction', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
      const resolvedPerms = [{ id: 'p1', slug: PERMISSION.APPOINTMENTS_READ }];
      rolesService.validateCustomPermissions.mockResolvedValueOnce(
        resolvedPerms,
      );
      rolesService.resolveCustomRole.mockResolvedValueOnce({
        id: 'role-custom-1',
        slug: 'custom-abc',
        name: 'Custom — New Staff',
      });
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-5',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-5' });

      const callerPermissions = [
        PERMISSION.APPOINTMENTS_READ,
        PERMISSION.CUSTOMERS_READ,
      ];
      await service.createWithNewUser(
        TENANT,
        {
          ...dto,
          roleSlug: CUSTOM_ROLE_SENTINEL,
          permissionSlugs: [PERMISSION.APPOINTMENTS_READ],
        } as any,
        callerPermissions,
      );

      expect(rolesService.validateCustomPermissions).toHaveBeenCalledWith(
        [PERMISSION.APPOINTMENTS_READ],
        callerPermissions,
      );
      expect(rolesService.resolveCustomRole).toHaveBeenCalledWith(
        TENANT,
        resolvedPerms,
        null,
        dto.fullName,
        manager,
      );
      expect(rolesService.findAssignableRoleBySlug).not.toHaveBeenCalled();
      expect(authService.createUserWithRole).toHaveBeenCalledWith(
        manager,
        expect.any(Object),
        { id: 'role-custom-1', slug: 'custom-abc', name: 'Custom — New Staff' },
        TENANT,
      );
      // The synthesized custom-role name embeds the recipient's OWN full
      // name ("Custom — New Staff") — it must never be quoted back at them
      // as their "role" in the credentials email.
      expect(email.sendStaffCredentials).toHaveBeenCalledWith(
        expect.objectContaining({ role: undefined }),
      );
    });

    it('does not email credentials when sendCredentialsByEmail is false (IntegrationStaffProvisioningService opts out — it sends its own set-password invitation instead)', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-10',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-10' });

      const result = await service.createWithNewUser(
        TENANT,
        dto,
        [],
        undefined,
        {
          sendCredentialsByEmail: false,
        },
      );

      expect(result.profile).toMatchObject({ id: 'staff-10' });
      expect(email.sendStaffCredentials).not.toHaveBeenCalled();
    });

    it('"other": propagates the privilege-escalation rejection from RolesService WITHOUT opening a transaction', async () => {
      rolesService.validateCustomPermissions.mockRejectedValueOnce(
        new AppError(ErrorCode.FORBIDDEN, {
          message: 'You cannot grant a permission you do not hold',
        }),
      );

      await expect(
        service.createWithNewUser(
          TENANT,
          {
            ...dto,
            roleSlug: CUSTOM_ROLE_SENTINEL,
            permissionSlugs: [PERMISSION.BILLING_MANAGE],
          } as any,
          [PERMISSION.APPOINTMENTS_READ],
        ),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(rolesService.resolveCustomRole).not.toHaveBeenCalled();
    });

    it('writes an audit entry for the role assigned on creation, when an actor is given', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-6',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-6' });

      await service.createWithNewUser(TENANT, dto, [], 'actor-1');

      // `entity_id` is the profile id returned by the transaction itself
      // (the mock EntityManager auto-generates one) — not the `staff-6`
      // reload mock below, which only backs the final response projection.
      expect(auditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'staff.role.assigned',
          entity_type: 'staff_profile',
          entity_id: 'generated-id',
        }),
      );
    });

    it('never throws when the audit write fails (best-effort)', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-7',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-7' });
      auditLogs.save.mockRejectedValueOnce(new Error('db down'));

      await expect(
        service.createWithNewUser(TENANT, dto, [], 'actor-1'),
      ).resolves.toEqual(
        expect.objectContaining({
          profile: expect.objectContaining({ id: 'staff-7' }),
        }),
      );
    });
  });

  describe('medical provider profile', () => {
    const doctorRole = { id: 'role-doctor', slug: ROLE.DOCTOR, name: 'Doctor' };
    const newDoctor = {
      email: 'dr@clinic.com',
      fullName: 'Dr New',
      roleSlug: ROLE.DOCTOR,
    };

    it('refuses a doctor without a grade and classifications before anything is written', async () => {
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce(doctorRole);
      await expect(
        service.createWithNewUser(TENANT, newDoctor as any),
      ).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
        publicContext: { reason: 'MEDICAL_PROFILE_REQUIRED' },
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('refuses a classification that is not selected for THIS clinic', async () => {
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce(doctorRole);
      authService.createUserWithRole.mockResolvedValueOnce({ id: 'u-dr' });
      manager.save.mockResolvedValueOnce({ id: 'staff-dr' });
      repo(ServiceCategory).find.mockResolvedValueOnce([]); // foreign / unselected
      await expect(
        service.createWithNewUser(TENANT, {
          ...newDoctor,
          professionalTitle: 'CONSULTANT',
          classificationIds: ['cat-foreign'],
        } as any),
      ).rejects.toMatchObject({
        publicContext: { reason: 'CATEGORY_NOT_SELECTED' },
      });
      expect(repo(StaffServiceCategory).save).not.toHaveBeenCalled();
    });

    it('assigning classifications to a non-provider is refused', async () => {
      staff.findOne.mockResolvedValueOnce({
        id: 'staff-1',
        is_medical_provider: false,
      });
      await expect(
        service.assignClassifications(TENANT, 'staff-1', {
          classificationIds: ['c1'],
        }),
      ).rejects.toMatchObject({
        publicContext: { reason: 'MEDICAL_PROFILE_NOT_ALLOWED' },
      });
    });

    it('only the owner manages the owner profile', async () => {
      rolesService.listUserRoles.mockResolvedValueOnce([{ slug: ROLE.MANAGER }]);
      await expect(
        service.upsertOwnMedicalProfile(TENANT, 'u1', { enabled: true }),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    });

    it("never removes an owner's profile, which would delete the account", async () => {
      staff.findOne.mockResolvedValue({ id: 'staff-o', user: { id: 'u-owner' } });
      rolesService.listUserRoles.mockResolvedValue([{ slug: ROLE.OWNER }]);
      userRoles.count.mockResolvedValue(1); // a second owner exists
      for (const act of [
        () => service.remove(TENANT, 'staff-o', 'someone-else'),
        () => service.setAvailability(TENANT, 'staff-o', false),
      ]) {
        await expect(act()).rejects.toMatchObject({
          code: ErrorCode.CONFLICT,
          publicContext: { reason: 'OWNER_PROFILE_USE_DISABLE' },
        });
      }
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe('update — role changes', () => {
    const loadedProfile = {
      id: 'staff-1',
      bio: 'Old',
      user: { id: 'u1', full_name: 'Sara' },
    };

    it('leaves the role untouched and skips the staff.manage check when roleSlug is omitted', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      await service.update(TENANT, 'staff-1', { bio: 'New' } as any, []);
      expect(rolesService.listUserRoles).not.toHaveBeenCalled();
    });

    it('rejects a role change from a caller without staff.manage', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      await expect(
        service.update(TENANT, 'staff-1', { roleSlug: ROLE.DOCTOR } as any, [
          PERMISSION.STAFF_UPDATE,
        ]),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(rolesService.findAssignableRoleBySlug).not.toHaveBeenCalled();
    });

    it('F-39: refuses a caller changing their OWN role', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      await expect(
        service.update(
          TENANT,
          'staff-1',
          { roleSlug: ROLE.MANAGER } as any,
          [PERMISSION.STAFF_MANAGE],
          'u1',
        ),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(rolesService.findAssignableRoleBySlug).not.toHaveBeenCalled();
    });

    it('F-39: propagates the escalation refusal for a role the caller may not grant', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      rolesService.listUserRoles.mockResolvedValueOnce([]);
      rolesService.assertCatalogueRoleGrantable.mockRejectedValueOnce(
        Object.assign(new Error('escalation'), { code: ErrorCode.FORBIDDEN }),
      );
      await expect(
        service.update(
          TENANT,
          'staff-1',
          { roleSlug: ROLE.MANAGER } as any,
          [PERMISSION.STAFF_MANAGE],
          'someone-else',
        ),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    });

    it('refuses to change the role of an owner/super_admin-held account', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      rolesService.listUserRoles.mockResolvedValueOnce([
        { id: 'r-owner', slug: ROLE.OWNER },
      ]);

      await expect(
        service.update(TENANT, 'staff-1', { roleSlug: ROLE.DOCTOR } as any, [
          PERMISSION.STAFF_MANAGE,
        ]),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    });

    it('reassigns user_roles and revokes sessions when the role actually changes', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      rolesService.listUserRoles.mockResolvedValueOnce([
        { id: 'r-recep', slug: ROLE.RECEPTIONIST, is_system: true },
      ]);
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce({
        id: 'r-manager',
        slug: ROLE.MANAGER,
        name: 'Manager',
      });

      await service.update(
        TENANT,
        'staff-1',
        { roleSlug: ROLE.MANAGER } as any,
        [PERMISSION.STAFF_MANAGE],
      );

      expect(repo(UserRole).delete).toHaveBeenCalledWith({
        user: { id: 'u1' },
      });
      expect(repo(UserRole).save).toHaveBeenCalled();
      expect(authService.revokeAllForUser).toHaveBeenCalledWith('u1');
    });

    it('is a no-op when the requested CATALOGUE role is already the sole held role — never opens a transaction', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      rolesService.listUserRoles.mockResolvedValueOnce([
        { id: 'r-doctor', slug: ROLE.DOCTOR },
      ]);
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce({
        id: 'r-doctor',
        slug: ROLE.DOCTOR,
        name: 'Doctor',
      });

      await service.update(
        TENANT,
        'staff-1',
        { roleSlug: ROLE.DOCTOR } as any,
        [PERMISSION.STAFF_MANAGE],
      );

      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(authService.revokeAllForUser).not.toHaveBeenCalled();
    });

    it('"other": validates permissions up front, then resolves the custom role INSIDE the transaction', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      rolesService.listUserRoles.mockResolvedValueOnce([
        { id: 'r-recep', slug: ROLE.RECEPTIONIST, is_system: true },
      ]);
      const resolvedPerms = [{ id: 'p1', slug: PERMISSION.APPOINTMENTS_READ }];
      rolesService.validateCustomPermissions.mockResolvedValueOnce(
        resolvedPerms,
      );
      rolesService.resolveCustomRole.mockResolvedValueOnce({
        id: 'role-custom-2',
        slug: 'custom-xyz',
        name: 'Custom — Sara',
      });

      const callerPermissions = [
        PERMISSION.STAFF_MANAGE,
        PERMISSION.APPOINTMENTS_READ,
      ];
      await service.update(
        TENANT,
        'staff-1',
        {
          roleSlug: CUSTOM_ROLE_SENTINEL,
          permissionSlugs: [PERMISSION.APPOINTMENTS_READ],
        } as any,
        callerPermissions,
      );

      expect(rolesService.validateCustomPermissions).toHaveBeenCalledWith(
        [PERMISSION.APPOINTMENTS_READ],
        callerPermissions,
      );
      expect(rolesService.resolveCustomRole).toHaveBeenCalledWith(
        TENANT,
        resolvedPerms,
        'u1',
        'Sara',
        manager,
      );
    });

    it('cleans up the old custom role if it becomes orphaned by the reassignment', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      const oldRole = {
        id: 'role-old-custom',
        slug: 'custom-old',
        is_system: false,
      };
      rolesService.listUserRoles.mockResolvedValueOnce([oldRole]);
      rolesService.findOne.mockResolvedValueOnce({
        ...oldRole,
        name: 'Custom — Sara',
        rolePermissions: [],
      });
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce({
        id: 'r-manager',
        slug: ROLE.MANAGER,
        name: 'Manager',
      });

      await service.update(
        TENANT,
        'staff-1',
        { roleSlug: ROLE.MANAGER } as any,
        [PERMISSION.STAFF_MANAGE],
      );

      expect(rolesService.deleteIfOrphanedCustomRole).toHaveBeenCalledWith(
        oldRole,
        manager,
      );
    });

    it('writes an audit entry with the previous and new role on a real change', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      const oldRole = {
        id: 'r-recep',
        slug: ROLE.RECEPTIONIST,
        is_system: true,
        name: 'Receptionist',
      };
      rolesService.listUserRoles.mockResolvedValueOnce([oldRole]);
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce({
        id: 'r-manager',
        slug: ROLE.MANAGER,
        name: 'Manager',
      });

      await service.update(
        TENANT,
        'staff-1',
        { roleSlug: ROLE.MANAGER } as any,
        [PERMISSION.STAFF_MANAGE],
        'actor-1',
      );

      expect(auditLogs.save).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'staff.role.changed',
          entity_type: 'staff_profile',
          entity_id: 'staff-1',
          old_values: expect.objectContaining({
            target_user_id: 'u1',
            role: expect.objectContaining({ slug: ROLE.RECEPTIONIST }),
          }),
          new_values: expect.objectContaining({
            role: expect.objectContaining({ slug: ROLE.MANAGER }),
          }),
        }),
      );
    });

    it('does not audit a true no-op (same catalogue role reselected)', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      rolesService.listUserRoles.mockResolvedValueOnce([
        { id: 'r-doctor', slug: ROLE.DOCTOR },
      ]);
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce({
        id: 'r-doctor',
        slug: ROLE.DOCTOR,
        name: 'Doctor',
      });

      await service.update(
        TENANT,
        'staff-1',
        { roleSlug: ROLE.DOCTOR } as any,
        [PERMISSION.STAFF_MANAGE],
        'actor-1',
      );

      expect(auditLogs.save).not.toHaveBeenCalled();
    });
  });

  describe('findAssignablePermissions', () => {
    it('delegates to RolesService.findGrantableForCaller and projects the assignable-permission view', async () => {
      const perms = [
        {
          id: 'p1',
          slug: PERMISSION.APPOINTMENTS_READ_OWN,
          name: 'Read own appointments',
          module: 'appointments',
          description: 'View only the appointments the current user owns.',
          scope: 'tenant',
        },
      ];
      rolesService.findGrantableForCaller.mockResolvedValueOnce(perms);

      const callerPermissions = [PERMISSION.APPOINTMENTS_READ_OWN];
      await expect(
        service.findAssignablePermissions(callerPermissions),
      ).resolves.toEqual([
        {
          id: 'p1',
          slug: PERMISSION.APPOINTMENTS_READ_OWN,
          name: 'Read own appointments',
          module: 'appointments',
          description: 'View only the appointments the current user owns.',
          scope: 'tenant',
          isOwnershipScoped: true,
        },
      ]);
      expect(rolesService.findGrantableForCaller).toHaveBeenCalledWith(
        callerPermissions,
      );
    });
  });

  describe('findAssignableRolePermissions', () => {
    it("delegates to RolesService.findAssignableRolePermissions and projects the role's full permission set", async () => {
      const perms = [
        {
          id: 'p1',
          slug: PERMISSION.APPOINTMENTS_READ_OWN,
          name: 'Read own appointments',
          module: 'appointments',
          description: 'View only the appointments the current user owns.',
          scope: 'tenant',
        },
        {
          id: 'p2',
          slug: PERMISSION.DASHBOARD_ACCESS,
          name: 'Access clinic dashboard',
          module: 'general',
          description: null,
          scope: 'tenant',
        },
      ];
      rolesService.findAssignableRolePermissions.mockResolvedValueOnce(perms);

      await expect(
        service.findAssignableRolePermissions('role-doctor', TENANT),
      ).resolves.toEqual([
        {
          id: 'p1',
          slug: PERMISSION.APPOINTMENTS_READ_OWN,
          name: 'Read own appointments',
          module: 'appointments',
          description: 'View only the appointments the current user owns.',
          scope: 'tenant',
          isOwnershipScoped: true,
        },
        {
          id: 'p2',
          slug: PERMISSION.DASHBOARD_ACCESS,
          name: 'Access clinic dashboard',
          module: 'general',
          description: null,
          scope: 'tenant',
          isOwnershipScoped: false,
        },
      ]);
      expect(rolesService.findAssignableRolePermissions).toHaveBeenCalledWith(
        'role-doctor',
        TENANT,
      );
    });

    it('returns an empty array when the role grants nothing', async () => {
      rolesService.findAssignableRolePermissions.mockResolvedValueOnce([]);
      await expect(
        service.findAssignableRolePermissions('role-empty', TENANT),
      ).resolves.toEqual([]);
    });
  });

  describe('findAssignableRoles', () => {
    it('delegates to RolesService.findAssignableForStaff, adding `bookable`', async () => {
      const roles = [{ id: 'r1', slug: 'receptionist', name: 'Receptionist' }];
      rolesService.findAssignableForStaff.mockResolvedValueOnce(roles);

      await expect(service.findAssignableRoles(TENANT)).resolves.toEqual([
        {
          id: 'r1',
          slug: 'receptionist',
          name: 'Receptionist',
          bookable: false,
        },
      ]);
      expect(rolesService.findAssignableForStaff).toHaveBeenCalledWith(TENANT);
    });

    it('`bookable` is true only for doctor/manager — never nurse or a custom role', async () => {
      const roles = [
        { id: 'r1', slug: 'doctor', name: 'Doctor' },
        { id: 'r2', slug: 'manager', name: 'Operations Manager' },
        { id: 'r3', slug: 'nurse', name: 'Nurse' },
        { id: 'r4', slug: 'custom-abc', name: 'Custom — Alice' },
      ];
      rolesService.findAssignableForStaff.mockResolvedValueOnce(roles);

      const result = await service.findAssignableRoles(TENANT);
      expect(result.map((r) => [r.slug, r.bookable])).toEqual([
        ['doctor', true],
        ['manager', true],
        ['nurse', false],
        ['custom-abc', false],
      ]);
    });
  });
});
