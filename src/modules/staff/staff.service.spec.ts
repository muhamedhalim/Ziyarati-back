import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
<<<<<<< HEAD
import { DataSource, QueryFailedError } from 'typeorm';
=======
import { DataSource, In } from 'typeorm';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
import { getRepositoryToken } from '@nestjs/typeorm';

import { StaffService } from './staff.service';
import { EmailService } from '../email/email.service';
<<<<<<< HEAD
=======
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { StaffService as StaffServiceEntity } from '../../entities/Staff/StaffService';
import { BranchUser } from '../../entities/Multi Branch/BranchUser';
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
<<<<<<< HEAD
import { CUSTOM_ROLE_SENTINEL, PERMISSION, ROLE } from '../../rbac/rbac.constants';
=======
import {
  CUSTOM_ROLE_SENTINEL,
  PERMISSION,
  ROLE,
} from '../../rbac/rbac.constants';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
import {
  createMockRepository,
  createMockEntityManager,
  createMockDataSource,
  MockRepository,
  MockDataSource,
  MockEntityManager,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';

describe('StaffService', () => {
  let service: StaffService;
  let staff: MockRepository;
  let staffServices: MockRepository;
  let branchUsers: MockRepository;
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
<<<<<<< HEAD
  let usage: { assertCountWithinLimit: jest.Mock; assertUserSeatWithinLimit: jest.Mock };
  let staffAccess: { getAccessStates: jest.Mock };
=======
  let usage: {
    assertCountWithinLimit: jest.Mock;
    assertUserSeatWithinLimit: jest.Mock;
  };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

  beforeEach(async () => {
    staff = createMockRepository();
    staffServices = createMockRepository();
    branchUsers = createMockRepository();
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
<<<<<<< HEAD
      findAssignableRoleBySlug: jest
        .fn()
        .mockResolvedValue({ id: 'role-receptionist', slug: ROLE.RECEPTIONIST, name: 'Receptionist' }),
=======
      findAssignableRoleBySlug: jest.fn().mockResolvedValue({
        id: 'role-receptionist',
        slug: ROLE.RECEPTIONIST,
        name: 'Receptionist',
      }),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      findAssignableRolePermissions: jest.fn().mockResolvedValue([]),
      findGrantableForCaller: jest.fn().mockResolvedValue([]),
      validateCustomPermissions: jest.fn(),
      resolveCustomRole: jest.fn(),
      deleteIfOrphanedCustomRole: jest.fn().mockResolvedValue(undefined),
      listUserRoles: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
<<<<<<< HEAD
    };
    usage = {
      assertCountWithinLimit: jest.fn().mockResolvedValue(undefined),
      assertUserSeatWithinLimit: jest.fn().mockResolvedValue(undefined),
    };
    staffAccess = { getAccessStates: jest.fn().mockResolvedValue(new Map()) };
=======
    };
    usage = {
      assertCountWithinLimit: jest.fn().mockResolvedValue(undefined),
      assertUserSeatWithinLimit: jest.fn().mockResolvedValue(undefined),
    };
    // The avatar-key binding is the behaviour under test (CR-37), so run the REAL implementation
    // over a tenant gate that mirrors the real prefix rule.
    const keyGate = Object.create(StorageService.prototype) as StorageService;
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        StaffService,
        { provide: getRepositoryToken(StaffProfile), useValue: staff },
        {
          provide: getRepositoryToken(StaffServiceEntity),
          useValue: staffServices,
        },
        { provide: getRepositoryToken(BranchUser), useValue: branchUsers },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: getRepositoryToken(UserRole), useValue: userRoles },
        { provide: getRepositoryToken(AuditLog), useValue: auditLogs },
<<<<<<< HEAD
        { provide: getRepositoryToken(Service), useValue: createMockRepository() },
        { provide: getRepositoryToken(Branch), useValue: createMockRepository() },
=======
        {
          provide: getRepositoryToken(Service),
          useValue: createMockRepository(),
        },
        {
          provide: getRepositoryToken(Branch),
          useValue: createMockRepository(),
        },
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        { provide: DataSource, useValue: dataSource },
        { provide: AuthService, useValue: authService },
        { provide: RolesService, useValue: rolesService },
        { provide: StorageService, useValue: storage },
        { provide: UsageService, useValue: usage },
        { provide: EmailService, useValue: email },
<<<<<<< HEAD
=======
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
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      ],
    }).compile();
    service = moduleRef.get(StaffService);
  });

  afterEach(() => jest.clearAllMocks());

<<<<<<< HEAD
  const repo = (entity: unknown) => manager.getRepository(entity) as unknown as MockRepository;

  describe('create', () => {
    it('creates a profile for a tenant user', async () => {
      users.findOne.mockResolvedValueOnce({ id: 'u1' });
      staff.findOne.mockResolvedValueOnce(null); // no existing profile
      staff.save.mockResolvedValueOnce({ id: 'staff-1' });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-1' }); // reload
      await expect(service.create(TENANT, { userId: 'u1' } as any)).resolves.toEqual({ id: 'staff-1' });
      expect(staff.create).toHaveBeenCalledWith(
        expect.objectContaining({ user: { id: 'u1' }, tenant: { id: TENANT } }),
      );
    });

    it('rejects a user not in the clinic', async () => {
      users.findOne.mockResolvedValueOnce(null);
      await expect(service.create(TENANT, { userId: 'x' } as any)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(users.findOne).toHaveBeenCalledWith({
        where: { id: 'x', tenant: { id: TENANT } },
      });
      expect(staff.findOne).not.toHaveBeenCalled();
    });

    it('rejects a duplicate staff profile for a user', async () => {
      users.findOne.mockResolvedValueOnce({ id: 'u1' });
      staff.findOne.mockResolvedValueOnce({ id: 'existing' });
      await expect(service.create(TENANT, { userId: 'u1' } as any)).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
      expect(staff.findOne).toHaveBeenCalledWith({
        where: { user: { id: 'u1' } },
        withDeleted: true,
      });
    });

    it('rejects a concurrent duplicate insert with the same clear conflict', async () => {
      users.findOne.mockResolvedValueOnce({ id: 'u1' });
      staff.findOne.mockResolvedValueOnce(null);
      staff.save.mockRejectedValueOnce(
        Object.assign(new QueryFailedError('INSERT', [], new Error('duplicate key')), {
          code: '23505',
        }),
      );

      await expect(service.create(TENANT, { userId: 'u1' } as any)).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        message: 'This user already has a staff profile',
      });
    });
  });
=======
  const repo = (entity: unknown) =>
    manager.getRepository(entity) as unknown as MockRepository;
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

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

      it('resolves branch manager, doctor and nurse accounts, scoped to the caller tenant', async () => {
        userRoles.find.mockResolvedValueOnce([
          { user: { id: 'u-branch-manager' } },
          { user: { id: 'u-doctor' } },
          { user: { id: 'u-nurse' } },
        ]);
        staff.findAndCount.mockResolvedValueOnce([[{ id: 'staff-1' }], 1]);

        await service.findAll(TENANT, query);

        const roleQuery = userRoles.find.mock.calls[0][0];
        expect(roleQuery.where.role.slug).toEqual(
          In([ROLE.BRANCH_MANAGER, ROLE.DOCTOR, ROLE.NURSE]),
        );
        expect(roleQuery.where.user).toEqual({ tenant: { id: TENANT } });
        // The staff query itself is narrowed to exactly those accounts AND the tenant.
        const staffQuery = staff.findAndCount.mock.calls[0][0];
        expect(staffQuery.where.user).toEqual({
          id: In(['u-branch-manager', 'u-doctor', 'u-nurse']),
        });
        expect(staffQuery.where.tenant).toEqual({ id: TENANT });
      });

      it('never offers a receptionist: the role set never contains it', async () => {
        userRoles.find.mockResolvedValueOnce([]);
        await service.findAll(TENANT, query);
        const slugs = (userRoles.find.mock.calls[0][0].where.role.slug as any)
          .value;
        expect(slugs).not.toContain(ROLE.RECEPTIONIST);
        expect(slugs).not.toContain(ROLE.OWNER);
        expect(slugs).not.toContain(ROLE.MANAGER);
        expect([...slugs].sort()).toEqual(
          [ROLE.BRANCH_MANAGER, ROLE.DOCTOR, ROLE.NURSE].sort(),
        );
      });

      it('returns an empty page without querying staff when no eligible role exists', async () => {
        userRoles.find.mockResolvedValueOnce([]);
        const res = await service.findAll(TENANT, query);
        expect(res).toEqual({ data: [], total: 0, page: 1, limit: 10 });
        expect(staff.findAndCount).not.toHaveBeenCalled();
      });

      it('cannot be widened by an explicit role: bookable + role=receptionist is empty', async () => {
        const res = await service.findAll(TENANT, {
          ...query,
          role: ROLE.RECEPTIONIST,
        });
        expect(res).toEqual({ data: [], total: 0, page: 1, limit: 10 });
        expect(userRoles.find).not.toHaveBeenCalled();
        expect(staff.findAndCount).not.toHaveBeenCalled();
      });

      it('AND-combines with an explicit role that is itself bookable', async () => {
        userRoles.find.mockResolvedValueOnce([{ user: { id: 'u-doctor' } }]);
        staff.findAndCount.mockResolvedValueOnce([[{ id: 'staff-1' }], 1]);
        await service.findAll(TENANT, { ...query, role: ROLE.DOCTOR });
        expect(userRoles.find.mock.calls[0][0].where.role.slug).toEqual(
          In([ROLE.DOCTOR]),
        );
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
      staff.findOne.mockResolvedValue({ id: 'staff-1', title: 'Old' });
      await service.update(TENANT, 'staff-1', { title: 'New' } as any);
      expect(staff.save).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'New' }),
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
<<<<<<< HEAD
      expect(storage.getSignedDownloadUrl).toHaveBeenCalledWith('t1/staff-avatar/x.jpg', TENANT);
=======
      expect(storage.getSignedDownloadUrl).toHaveBeenCalledWith(
        't1/staff-avatar/x.jpg',
        TENANT,
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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

<<<<<<< HEAD
      expect(storage.assertKeyBelongsToTenant).toHaveBeenCalledWith('new-key.jpg', TENANT);
      expect(staff.save).toHaveBeenCalledWith(expect.objectContaining({ avatar_storage_key: 'new-key.jpg' }));
      expect(storage.deleteObject).toHaveBeenCalledWith('old-key.jpg', TENANT);
=======
      expect(storage.assertAvatarKey).toHaveBeenCalledWith(
        `${TENANT}/staff_avatar/new-key.jpg`,
        TENANT,
      );
      expect(staff.save).toHaveBeenCalledWith(
        expect.objectContaining({ avatar_storage_key: `${TENANT}/staff_avatar/new-key.jpg` }),
      );
      expect(storage.deleteObject).toHaveBeenCalledWith(`${TENANT}/staff_avatar/old-key.jpg`, TENANT);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
        service.update(TENANT, 'staff-1', { avatarStorageKey: 'OTHER-TENANT/staff_avatar/x.jpg' } as any),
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

      await service.update(TENANT, 'staff-1', { avatarStorageKey: null } as any);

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
<<<<<<< HEAD
      expect(staff.save).toHaveBeenCalledWith(expect.objectContaining({ avatar_storage_key: null }));
      expect(storage.deleteObject).toHaveBeenCalledWith('old-key.jpg', TENANT);
=======
      expect(staff.save).toHaveBeenCalledWith(
        expect.objectContaining({ avatar_storage_key: null }),
      );
      expect(storage.deleteObject).toHaveBeenCalledWith(`${TENANT}/staff_avatar/old-key.jpg`, TENANT);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });

    it('update leaves the avatar untouched when avatarStorageKey is omitted', async () => {
      staff.findOne.mockResolvedValue({
        id: 'staff-1',
        avatar_storage_key: 'kept-key.jpg',
      });

      await service.update(TENANT, 'staff-1', { title: 'New' } as any);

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

      await service.update(TENANT, 'staff-1', { title: 'New' } as any);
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
    it('replaces qualified services after validating them', async () => {
      staff.findOne.mockResolvedValue({ id: 'staff-1' });
      repo(Service).find.mockResolvedValueOnce([{ id: 'svc1' }]);
      await service.assignServices(TENANT, 'staff-1', {
        serviceIds: ['svc1'],
      } as any);
      expect(repo(StaffServiceEntity).delete).toHaveBeenCalledWith({
        staff: { id: 'staff-1' },
      });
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

<<<<<<< HEAD
  describe('findEligibleUsers', () => {
    it('excludes users who already have a staff profile and maps role info', async () => {
      staff.find.mockResolvedValueOnce([{ id: 'sp1', user: { id: 'u-linked' } }]);
      users.findAndCount.mockResolvedValueOnce([
        [
          {
            id: 'u1',
            full_name: 'Sara',
            email: 's@x.com',
            userRoles: [{ role: { slug: 'receptionist', name: 'Receptionist' } }],
          },
          { id: 'u2', full_name: 'No Role', email: 'n@x.com', userRoles: [] },
        ],
        2,
      ]);

      const res = await service.findEligibleUsers(TENANT, { page: 1, limit: 10 } as any);

      expect(staff.find).toHaveBeenCalledWith(
        expect.objectContaining({ withDeleted: true }),
      );
      expect(res.total).toBe(2);
      expect(res.data[0]).toEqual({
        id: 'u1',
        fullName: 'Sara',
        email: 's@x.com',
        role: { slug: 'receptionist', name: 'Receptionist' },
      });
      expect(res.data[1].role).toBeNull();
    });

    it('adds a name/email OR filter when search is provided', async () => {
      staff.find.mockResolvedValueOnce([]);
      users.findAndCount.mockResolvedValueOnce([[], 0]);

      await service.findEligibleUsers(TENANT, { page: 1, limit: 10, search: 'sara' } as any);

      const [{ where }] = users.findAndCount.mock.calls[0];
      expect(Array.isArray(where)).toBe(true);
      expect(where).toHaveLength(2);
    });
  });

=======
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  describe('createWithNewUser', () => {
    const dto = {
      email: 'New.Staff@Clinic.com',
      fullName: 'New Staff',
      title: 'Nurse',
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
<<<<<<< HEAD
      users.findOne.mockResolvedValueOnce(null);
      authService.createUserWithRole.mockRejectedValueOnce(
        new AppError(ErrorCode.EMAIL_ALREADY_EXISTS),
      );

      await expect(service.createWithNewUser(TENANT, dto)).rejects.toMatchObject({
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
        new AppError(ErrorCode.UNPROCESSABLE_ENTITY, { message: 'user limit reached' }),
=======
      users.findOne.mockResolvedValueOnce(null);
      authService.createUserWithRole.mockRejectedValueOnce(
        new AppError(ErrorCode.EMAIL_ALREADY_EXISTS),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
      expect(usage.assertUserSeatWithinLimit).toHaveBeenCalledWith(TENANT, manager);
      expect(rolesService.findAssignableRoleBySlug).toHaveBeenCalledWith(ROLE.RECEPTIONIST, TENANT);
=======
      expect(usage.assertUserSeatWithinLimit).toHaveBeenCalledWith(
        TENANT,
        manager,
      );
      expect(rolesService.findAssignableRoleBySlug).toHaveBeenCalledWith(
        ROLE.RECEPTIONIST,
        TENANT,
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
      expect(result.profile).toEqual({ id: 'staff-1' });
      expect(typeof result.temporaryPassword).toBe('string');
      expect(result.temporaryPassword.length).toBeGreaterThanOrEqual(8);
    });

    it('emails the temporary password and login link after the transaction commits', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
<<<<<<< HEAD
      authService.createUserWithRole.mockResolvedValueOnce({ id: 'new-user-8' });
=======
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-8',
      });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
      authService.createUserWithRole.mockResolvedValueOnce({ id: 'new-user-9' });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-9' });
      email.sendStaffCredentials.mockRejectedValueOnce(new Error('provider unreachable'));
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
=======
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
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

      const result = await service.createWithNewUser(TENANT, dto);

      expect(result.profile).toEqual({ id: 'staff-9' });
      expect(typeof result.temporaryPassword).toBe('string');
      const loggedMessages = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(loggedMessages.some((m) => m.includes('new-user-9'))).toBe(true);
<<<<<<< HEAD
      expect(loggedMessages.some((m) => m.includes(result.temporaryPassword))).toBe(false);
=======
      expect(
        loggedMessages.some((m) => m.includes(result.temporaryPassword)),
      ).toBe(false);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
      authService.createUserWithRole.mockResolvedValueOnce({ id: 'new-user-4' });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-4' });

      await service.createWithNewUser(TENANT, { ...dto, roleSlug: ROLE.DOCTOR } as any);

      expect(rolesService.findAssignableRoleBySlug).toHaveBeenCalledWith(ROLE.DOCTOR, TENANT);
=======
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-4',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-4' });

      await service.createWithNewUser(TENANT, {
        ...dto,
        roleSlug: ROLE.DOCTOR,
      } as any);

      expect(rolesService.findAssignableRoleBySlug).toHaveBeenCalledWith(
        ROLE.DOCTOR,
        TENANT,
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
      authService.createUserWithRole.mockResolvedValueOnce({ id: 'new-user-11' });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-11' });

      await service.createWithNewUser(TENANT, { ...dto, roleSlug: 'custom-abc' } as any);
=======
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-11',
      });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-11' });

      await service.createWithNewUser(TENANT, {
        ...dto,
        roleSlug: 'custom-abc',
      } as any);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

      expect(rolesService.resolveCustomRole).not.toHaveBeenCalled();
      expect(email.sendStaffCredentials).toHaveBeenCalledWith(
        expect.objectContaining({ role: undefined }),
      );
    });

    it('"other": validates permissions up front, then synthesizes the custom role INSIDE the transaction', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
      const resolvedPerms = [{ id: 'p1', slug: PERMISSION.APPOINTMENTS_READ }];
<<<<<<< HEAD
      rolesService.validateCustomPermissions.mockResolvedValueOnce(resolvedPerms);
=======
      rolesService.validateCustomPermissions.mockResolvedValueOnce(
        resolvedPerms,
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      rolesService.resolveCustomRole.mockResolvedValueOnce({
        id: 'role-custom-1',
        slug: 'custom-abc',
        name: 'Custom — New Staff',
      });
<<<<<<< HEAD
      authService.createUserWithRole.mockResolvedValueOnce({ id: 'new-user-5' });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-5' });

      const callerPermissions = [PERMISSION.APPOINTMENTS_READ, PERMISSION.CUSTOMERS_READ];
      await service.createWithNewUser(
        TENANT,
        { ...dto, roleSlug: CUSTOM_ROLE_SENTINEL, permissionSlugs: [PERMISSION.APPOINTMENTS_READ] } as any,
=======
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
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
      authService.createUserWithRole.mockResolvedValueOnce({ id: 'new-user-10' });
      staff.findOne.mockResolvedValueOnce({ id: 'staff-10' });

      const result = await service.createWithNewUser(TENANT, dto, [], undefined, {
        sendCredentialsByEmail: false,
      });
=======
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
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

      expect(result.profile).toEqual({ id: 'staff-10' });
      expect(email.sendStaffCredentials).not.toHaveBeenCalled();
    });

    it('"other": propagates the privilege-escalation rejection from RolesService WITHOUT opening a transaction', async () => {
      rolesService.validateCustomPermissions.mockRejectedValueOnce(
<<<<<<< HEAD
        new AppError(ErrorCode.FORBIDDEN, { message: 'You cannot grant a permission you do not hold' }),
=======
        new AppError(ErrorCode.FORBIDDEN, {
          message: 'You cannot grant a permission you do not hold',
        }),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      );

      await expect(
        service.createWithNewUser(
          TENANT,
<<<<<<< HEAD
          { ...dto, roleSlug: CUSTOM_ROLE_SENTINEL, permissionSlugs: [PERMISSION.BILLING_MANAGE] } as any,
=======
          {
            ...dto,
            roleSlug: CUSTOM_ROLE_SENTINEL,
            permissionSlugs: [PERMISSION.BILLING_MANAGE],
          } as any,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
          [PERMISSION.APPOINTMENTS_READ],
        ),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(rolesService.resolveCustomRole).not.toHaveBeenCalled();
    });

    it('writes an audit entry for the role assigned on creation, when an actor is given', async () => {
      users.findOne.mockResolvedValueOnce(null);
      users.count.mockResolvedValueOnce(0);
<<<<<<< HEAD
      authService.createUserWithRole.mockResolvedValueOnce({ id: 'new-user-6' });
=======
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-6',
      });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
      authService.createUserWithRole.mockResolvedValueOnce({ id: 'new-user-7' });
=======
      authService.createUserWithRole.mockResolvedValueOnce({
        id: 'new-user-7',
      });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      staff.findOne.mockResolvedValueOnce({ id: 'staff-7' });
      auditLogs.save.mockRejectedValueOnce(new Error('db down'));

      await expect(
        service.createWithNewUser(TENANT, dto, [], 'actor-1'),
<<<<<<< HEAD
      ).resolves.toEqual(expect.objectContaining({ profile: { id: 'staff-7' } }));
=======
      ).resolves.toEqual(
        expect.objectContaining({ profile: { id: 'staff-7' } }),
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });
  });

  describe('update — role changes', () => {
<<<<<<< HEAD
    const loadedProfile = { id: 'staff-1', title: 'Old', user: { id: 'u1', full_name: 'Sara' } };
=======
    const loadedProfile = {
      id: 'staff-1',
      title: 'Old',
      user: { id: 'u1', full_name: 'Sara' },
    };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

    it('leaves the role untouched and skips the staff.manage check when roleSlug is omitted', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      await service.update(TENANT, 'staff-1', { title: 'New' } as any, []);
      expect(rolesService.listUserRoles).not.toHaveBeenCalled();
    });

    it('rejects a role change from a caller without staff.manage', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      await expect(
<<<<<<< HEAD
        service.update(TENANT, 'staff-1', { roleSlug: ROLE.DOCTOR } as any, [PERMISSION.STAFF_UPDATE]),
=======
        service.update(TENANT, 'staff-1', { roleSlug: ROLE.DOCTOR } as any, [
          PERMISSION.STAFF_UPDATE,
        ]),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(rolesService.findAssignableRoleBySlug).not.toHaveBeenCalled();
    });

    it('refuses to change the role of an owner/super_admin-held account', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
<<<<<<< HEAD
      rolesService.listUserRoles.mockResolvedValueOnce([{ id: 'r-owner', slug: ROLE.OWNER }]);

      await expect(
        service.update(TENANT, 'staff-1', { roleSlug: ROLE.DOCTOR } as any, [PERMISSION.STAFF_MANAGE]),
=======
      rolesService.listUserRoles.mockResolvedValueOnce([
        { id: 'r-owner', slug: ROLE.OWNER },
      ]);

      await expect(
        service.update(TENANT, 'staff-1', { roleSlug: ROLE.DOCTOR } as any, [
          PERMISSION.STAFF_MANAGE,
        ]),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    });

    it('reassigns user_roles and revokes sessions when the role actually changes', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      rolesService.listUserRoles.mockResolvedValueOnce([
        { id: 'r-recep', slug: ROLE.RECEPTIONIST, is_system: true },
      ]);
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce({
        id: 'r-doctor',
        slug: ROLE.DOCTOR,
        name: 'Doctor',
      });

<<<<<<< HEAD
      await service.update(TENANT, 'staff-1', { roleSlug: ROLE.DOCTOR } as any, [PERMISSION.STAFF_MANAGE]);

      expect(repo(UserRole).delete).toHaveBeenCalledWith({ user: { id: 'u1' } });
=======
      await service.update(
        TENANT,
        'staff-1',
        { roleSlug: ROLE.DOCTOR } as any,
        [PERMISSION.STAFF_MANAGE],
      );

      expect(repo(UserRole).delete).toHaveBeenCalledWith({
        user: { id: 'u1' },
      });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      expect(repo(UserRole).save).toHaveBeenCalled();
      expect(authService.revokeAllForUser).toHaveBeenCalledWith('u1');
    });

    it('is a no-op when the requested CATALOGUE role is already the sole held role — never opens a transaction', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
<<<<<<< HEAD
      rolesService.listUserRoles.mockResolvedValueOnce([{ id: 'r-doctor', slug: ROLE.DOCTOR }]);
=======
      rolesService.listUserRoles.mockResolvedValueOnce([
        { id: 'r-doctor', slug: ROLE.DOCTOR },
      ]);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce({
        id: 'r-doctor',
        slug: ROLE.DOCTOR,
        name: 'Doctor',
      });

<<<<<<< HEAD
      await service.update(TENANT, 'staff-1', { roleSlug: ROLE.DOCTOR } as any, [PERMISSION.STAFF_MANAGE]);
=======
      await service.update(
        TENANT,
        'staff-1',
        { roleSlug: ROLE.DOCTOR } as any,
        [PERMISSION.STAFF_MANAGE],
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(authService.revokeAllForUser).not.toHaveBeenCalled();
    });

    it('"other": validates permissions up front, then resolves the custom role INSIDE the transaction', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
      rolesService.listUserRoles.mockResolvedValueOnce([
        { id: 'r-recep', slug: ROLE.RECEPTIONIST, is_system: true },
      ]);
      const resolvedPerms = [{ id: 'p1', slug: PERMISSION.APPOINTMENTS_READ }];
<<<<<<< HEAD
      rolesService.validateCustomPermissions.mockResolvedValueOnce(resolvedPerms);
=======
      rolesService.validateCustomPermissions.mockResolvedValueOnce(
        resolvedPerms,
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      rolesService.resolveCustomRole.mockResolvedValueOnce({
        id: 'role-custom-2',
        slug: 'custom-xyz',
        name: 'Custom — Sara',
      });

<<<<<<< HEAD
      const callerPermissions = [PERMISSION.STAFF_MANAGE, PERMISSION.APPOINTMENTS_READ];
      await service.update(
        TENANT,
        'staff-1',
        { roleSlug: CUSTOM_ROLE_SENTINEL, permissionSlugs: [PERMISSION.APPOINTMENTS_READ] } as any,
=======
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
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
      const oldRole = { id: 'role-old-custom', slug: 'custom-old', is_system: false };
      rolesService.listUserRoles.mockResolvedValueOnce([oldRole]);
      rolesService.findOne.mockResolvedValueOnce({ ...oldRole, name: 'Custom — Sara', rolePermissions: [] });
=======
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
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      rolesService.findAssignableRoleBySlug.mockResolvedValueOnce({
        id: 'r-doctor',
        slug: ROLE.DOCTOR,
        name: 'Doctor',
      });

<<<<<<< HEAD
      await service.update(TENANT, 'staff-1', { roleSlug: ROLE.DOCTOR } as any, [PERMISSION.STAFF_MANAGE]);

      expect(rolesService.deleteIfOrphanedCustomRole).toHaveBeenCalledWith(oldRole, manager);
=======
      await service.update(
        TENANT,
        'staff-1',
        { roleSlug: ROLE.DOCTOR } as any,
        [PERMISSION.STAFF_MANAGE],
      );

      expect(rolesService.deleteIfOrphanedCustomRole).toHaveBeenCalledWith(
        oldRole,
        manager,
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });

    it('writes an audit entry with the previous and new role on a real change', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
<<<<<<< HEAD
      const oldRole = { id: 'r-recep', slug: ROLE.RECEPTIONIST, is_system: true, name: 'Receptionist' };
=======
      const oldRole = {
        id: 'r-recep',
        slug: ROLE.RECEPTIONIST,
        is_system: true,
        name: 'Receptionist',
      };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      rolesService.listUserRoles.mockResolvedValueOnce([oldRole]);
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
            role: expect.objectContaining({ slug: ROLE.DOCTOR }),
          }),
        }),
      );
    });

    it('does not audit a true no-op (same catalogue role reselected)', async () => {
      staff.findOne.mockResolvedValue(loadedProfile);
<<<<<<< HEAD
      rolesService.listUserRoles.mockResolvedValueOnce([{ id: 'r-doctor', slug: ROLE.DOCTOR }]);
=======
      rolesService.listUserRoles.mockResolvedValueOnce([
        { id: 'r-doctor', slug: ROLE.DOCTOR },
      ]);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
      await expect(service.findAssignablePermissions(callerPermissions)).resolves.toEqual([
=======
      await expect(
        service.findAssignablePermissions(callerPermissions),
      ).resolves.toEqual([
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
      expect(rolesService.findGrantableForCaller).toHaveBeenCalledWith(callerPermissions);
=======
      expect(rolesService.findGrantableForCaller).toHaveBeenCalledWith(
        callerPermissions,
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
      expect(rolesService.findAssignableRolePermissions).toHaveBeenCalledWith('role-doctor', TENANT);
=======
      expect(rolesService.findAssignableRolePermissions).toHaveBeenCalledWith(
        'role-doctor',
        TENANT,
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
