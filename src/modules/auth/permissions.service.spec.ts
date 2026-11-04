import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { PermissionsService } from './permissions.service';
import { Permission } from '../../entities/Auth&RBAC/Permission';
import { AuditLog } from '../../entities/Auth&RBAC/AuditLog';
import { ErrorCode } from '../../common/errors';
import {
  PERMISSION,
  RESERVED_PERMISSION_SLUGS,
} from '../../rbac/rbac.constants';
import {
  createMockEntityManager,
  createMockRepository,
  MockEntityManager,
  MockRepository,
} from '../../../test/utils/mock-factories';

describe('PermissionsService', () => {
  let service: PermissionsService;
  let permissions: MockRepository;
  let auditLogs: MockRepository;
  let txManager: MockEntityManager;

  beforeEach(async () => {
    permissions = createMockRepository();
    auditLogs = createMockRepository();
    txManager = createMockEntityManager(
      new Map<unknown, MockRepository>([
        [Permission, permissions],
        [AuditLog, auditLogs],
      ]),
    );
    (permissions as unknown as { manager: unknown }).manager = {
      transaction: jest.fn(async (cb: (m: MockEntityManager) => unknown) =>
        cb(txManager),
      ),
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        PermissionsService,
        { provide: getRepositoryToken(Permission), useValue: permissions },
        { provide: getRepositoryToken(AuditLog), useValue: auditLogs },
      ],
    }).compile();
    service = moduleRef.get(PermissionsService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('create', () => {
    it('creates a new permission slug and audits it', async () => {
      permissions.findOne.mockResolvedValueOnce(null);
      permissions.save.mockResolvedValueOnce({ id: 'p1', slug: 'a.b' });

      const result = await service.create(
        { slug: 'a.b', name: 'A B', module: 'a' } as any,
        'admin-1',
      );
      expect(result).toEqual({ id: 'p1', slug: 'a.b' });
      expect(auditLogs.create.mock.calls[0][0]).toMatchObject({
        action: 'rbac.permission.created',
        entity_type: 'permission',
        entity_id: 'p1',
        entity_label: 'a.b',
        user: { id: 'admin-1' },
      });
    });

    it('rejects a duplicate slug with CONFLICT', async () => {
      permissions.findOne.mockResolvedValueOnce({ id: 'existing' });
      await expect(
        service.create({ slug: 'a.b' } as any),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
      expect(permissions.save).not.toHaveBeenCalled();
      expect(auditLogs.save).not.toHaveBeenCalled();
    });
  });

  describe('findAll', () => {
    it('filters by module when provided', async () => {
      await service.findAll('billing');
      const where = permissions.find.mock.calls[0][0].where;
      expect(where.module).toBe('billing');
    });

    it('hides platform-reserved slugs from a tenant viewer (the default)', async () => {
      await service.findAll();
      const where = permissions.find.mock.calls[0][0].where;
      // FindOperator(not, in(<every reserved slug>))
      const excluded = where.slug.child?.value ?? where.slug.value?.value;
      expect(new Set(excluded)).toEqual(new Set(RESERVED_PERMISSION_SLUGS));
      expect(excluded).toContain(PERMISSION.ROLES_MANAGE);
    });

    it('shows the whole catalogue to a platform viewer', async () => {
      await service.findAll(undefined, { includeReserved: true });
      expect(permissions.find).toHaveBeenCalledWith(
        expect.objectContaining({ where: {} }),
      );
    });
  });

  describe('findOne', () => {
    it('returns a permission by id', async () => {
      permissions.findOne.mockResolvedValueOnce({ id: 'p1', slug: 'a.b' });
      await expect(service.findOne('p1')).resolves.toEqual({
        id: 'p1',
        slug: 'a.b',
      });
    });

    it('throws PERMISSION_NOT_FOUND when missing', async () => {
      permissions.findOne.mockResolvedValueOnce(null);
      await expect(service.findOne('nope')).rejects.toMatchObject({
        code: ErrorCode.PERMISSION_NOT_FOUND,
      });
    });

    it('reports a reserved permission as NOT FOUND to a tenant viewer (no probing)', async () => {
      permissions.findOne.mockResolvedValueOnce({
        id: 'p1',
        slug: PERMISSION.ROLES_MANAGE,
      });
      await expect(
        service.findOne('p1', { includeReserved: false }),
      ).rejects.toMatchObject({ code: ErrorCode.PERMISSION_NOT_FOUND });
    });

    it('returns a reserved permission to a platform viewer', async () => {
      const row = { id: 'p1', slug: PERMISSION.ROLES_MANAGE };
      permissions.findOne.mockResolvedValueOnce(row);
      await expect(
        service.findOne('p1', { includeReserved: true }),
      ).resolves.toBe(row);
    });
  });

  describe('update / remove', () => {
    it('updates an existing permission and audits the before/after', async () => {
      permissions.findOne.mockResolvedValueOnce({
        id: 'p1',
        slug: 'a.b',
        name: 'old',
        module: 'a',
      });
      permissions.save.mockImplementationOnce(async (p: any) => p);
      const result = await service.update(
        'p1',
        { name: 'new' } as any,
        'admin-1',
      );
      expect(result).toEqual(expect.objectContaining({ name: 'new' }));
      expect(auditLogs.create.mock.calls[0][0]).toMatchObject({
        action: 'rbac.permission.updated',
        old_values: { name: 'old', module: 'a' },
        new_values: { name: 'new', module: 'a', result: 'applied' },
      });
    });

    it('removes a stray (non-registry) permission and audits it with its id', async () => {
      const row = { id: 'p1', slug: 'legacy.stray.row' };
      permissions.findOne.mockResolvedValueOnce(row);
      permissions.remove.mockImplementationOnce(async (p: any) => {
        delete p.id; // TypeORM clears the PK on the removed instance
        return p;
      });
      await service.remove('p1', 'admin-1');
      expect(permissions.remove).toHaveBeenCalled();
      expect(auditLogs.create.mock.calls[0][0]).toMatchObject({
        action: 'rbac.permission.deleted',
        entity_id: 'p1',
        entity_label: 'legacy.stray.row',
        user: { id: 'admin-1' },
      });
    });

    it('REFUSES to delete a permission that is part of the code-level registry', async () => {
      permissions.findOne.mockResolvedValueOnce({
        id: 'p1',
        slug: PERMISSION.APPOINTMENTS_READ,
      });
      await expect(service.remove('p1', 'admin-1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
      expect(permissions.remove).not.toHaveBeenCalled();
      expect(auditLogs.save).not.toHaveBeenCalled();
    });

    it('throws when removing a missing permission', async () => {
      permissions.findOne.mockResolvedValueOnce(null);
      await expect(service.remove('nope')).rejects.toMatchObject({
        code: ErrorCode.PERMISSION_NOT_FOUND,
      });
    });
  });
});
