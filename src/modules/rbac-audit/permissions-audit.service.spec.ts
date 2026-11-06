import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { plainToInstance } from 'class-transformer';

import { Permission } from '../../entities/Auth&RBAC/Permission';
import { Role } from '../../entities/Auth&RBAC/Role';
import { ErrorCode } from '../../common/errors';
import {
  createMockRepository,
  createMockQueryBuilder,
  MockQueryBuilder,
  MockRepository,
} from '../../../test/utils/mock-factories';
import { PermissionsAuditService } from './permissions-audit.service';
import { RbacAuditService } from './rbac-audit.service';
import { QueryPermissionsDto } from './dto/query-permissions.dto';
import { QueryRolesDto } from './dto/query-roles.dto';

describe('PermissionsAuditService', () => {
  let service: PermissionsAuditService;
  let perms: MockRepository;
  let roles: MockRepository;
  const audit = { findingsForPermission: jest.fn(async () => []) };

  beforeEach(async () => {
    perms = createMockRepository();
    roles = createMockRepository();
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        PermissionsAuditService,
        { provide: getRepositoryToken(Permission), useValue: perms },
        { provide: getRepositoryToken(Role), useValue: roles },
        { provide: RbacAuditService, useValue: audit },
      ],
    }).compile();
    service = moduleRef.get(PermissionsAuditService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('stats', () => {
    it('derives unassigned from total minus assigned and coerces raw strings', async () => {
      const totalsQb = createMockQueryBuilder();
      totalsQb.getRawOne.mockResolvedValue({
        total: '10', modules: '4', highRisk: '3', critical: '1', deprecated: '2', missing: '5',
      });
      const assignedQb = createMockQueryBuilder();
      assignedQb.getCount.mockResolvedValue(7);
      perms.createQueryBuilder
        .mockReturnValueOnce(totalsQb)
        .mockReturnValueOnce(assignedQb);

      const stats = await service.stats();
      expect(stats).toEqual({
        totalPermissions: 10,
        totalModules: 4,
        assignedPermissions: 7,
        unassignedPermissions: 3,
        highRiskPermissions: 3,
        criticalPermissions: 1,
        deprecatedPermissions: 2,
        missingDescriptions: 5,
      });
    });
  });

  describe('list', () => {
    it('maps rows, derives status, and counts distinct effective users', async () => {
      const countQb = createMockQueryBuilder();
      countQb.getCount.mockResolvedValue(2);
      const dataQb = createMockQueryBuilder();
      dataQb.getRawMany.mockResolvedValue([
        { p_id: 'p1', p_name: 'Read', p_slug: 'a.read', p_module: 'm', p_description: null, p_scope: 'tenant', p_risk: 'low', p_deprecated: false, p_created: new Date('2024-01-01T00:00:00Z'), p_updated: new Date('2024-01-02T00:00:00Z'), roleCount: '2', userCount: '5' },
        { p_id: 'p2', p_name: 'Delete', p_slug: 'a.delete', p_module: 'm', p_description: 'x', p_scope: 'tenant', p_risk: 'high', p_deprecated: true, p_created: new Date('2024-01-01T00:00:00Z'), p_updated: new Date('2024-01-02T00:00:00Z'), roleCount: '0', userCount: '0' },
      ]);
      perms.createQueryBuilder
        .mockReturnValueOnce(countQb)
        .mockReturnValueOnce(dataQb);

      const res = await service.list(plainToInstance(QueryPermissionsDto, {}));

      expect(res.total).toBe(2);
      expect(res.data[0]).toMatchObject({
        id: 'p1', slug: 'a.read', status: 'active', roleCount: 2, effectiveUserCount: 5,
      });
      expect(res.data[1].status).toBe('deprecated');

      // Distinct effective-user counting must be wired into the SQL.
      const distinctSelected = (dataQb as MockQueryBuilder).addSelect.mock.calls
        .some((c) => String(c[0]).includes('COUNT(DISTINCT u.id)'));
      expect(distinctSelected).toBe(true);
    });
  });

  describe('compareRoles', () => {
    it('rejects comparing a role with itself', async () => {
      await expect(
        service.compareRoles({ roleA: 'same', roleB: 'same' }),
      ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    });

    it('rejects when a role does not exist', async () => {
      roles.findOne.mockResolvedValueOnce(null); // roleA missing
      roles.findOne.mockResolvedValueOnce({ id: 'b', name: 'B', slug: 'b' });
      await expect(
        service.compareRoles({ roleA: 'a', roleB: 'b' }),
      ).rejects.toMatchObject({ code: ErrorCode.ROLE_NOT_FOUND });
    });

    it('splits permissions into shared / only-A / only-B', async () => {
      roles.findOne
        .mockResolvedValueOnce({ id: 'a', name: 'Role A', slug: 'role_a' })
        .mockResolvedValueOnce({ id: 'b', name: 'Role B', slug: 'role_b' });

      const permsA = createMockQueryBuilder();
      permsA.getRawMany.mockResolvedValue([
        { id: 'p1', slug: 'users.read', name: 'Read', module: 'users', risk: 'low', scope: 'tenant', deprecated: false },
        { id: 'p2', slug: 'users.create', name: 'Create', module: 'users', risk: 'medium', scope: 'tenant', deprecated: false },
      ]);
      const permsB = createMockQueryBuilder();
      permsB.getRawMany.mockResolvedValue([
        { id: 'p1', slug: 'users.read', name: 'Read', module: 'users', risk: 'low', scope: 'tenant', deprecated: false },
        { id: 'p3', slug: 'billing.refund', name: 'Refund', module: 'billing', risk: 'critical', scope: 'tenant', deprecated: false },
      ]);
      perms.createQueryBuilder
        .mockReturnValueOnce(permsA)
        .mockReturnValueOnce(permsB);

      const res = await service.compareRoles({ roleA: 'a', roleB: 'b' });

      expect(res.counts).toEqual({ shared: 1, onlyA: 1, onlyB: 1 });
      expect(res.shared.map((p) => p.slug)).toEqual(['users.read']);
      expect(res.onlyA.map((p) => p.slug)).toEqual(['users.create']);
      expect(res.onlyB.map((p) => p.slug)).toEqual(['billing.refund']);
    });
  });
  describe('active users only (departed staff are not "effective users")', () => {
    it('joins users with the deleted/inactive guard and counts DISTINCT u.id', async () => {
      const countQb = createMockQueryBuilder();
      const dataQb = createMockQueryBuilder();
      dataQb.getRawMany.mockResolvedValue([]);
      perms.createQueryBuilder
        .mockReturnValueOnce(countQb)
        .mockReturnValueOnce(dataQb);
      await service.list(plainToInstance(QueryPermissionsDto, {}));

      const joins = (dataQb as MockQueryBuilder).leftJoin.mock.calls.map((c) =>
        c.join(' '),
      );
      expect(joins.some((j) => j.includes('u.deleted_at IS NULL') && j.includes('u.is_active = true'))).toBe(true);
      const counts = (dataQb as MockQueryBuilder).addSelect.mock.calls.map((c) => String(c[0]));
      expect(counts).toContain('COUNT(DISTINCT u.id)');
      expect(counts.some((c) => c.includes('ur."userId"'))).toBe(false);
    });
  });

  describe('list filters', () => {
    const run = async (dto: Record<string, unknown>) => {
      const countQb = createMockQueryBuilder();
      const dataQb = createMockQueryBuilder();
      dataQb.getRawMany.mockResolvedValue([]);
      perms.createQueryBuilder
        .mockReturnValueOnce(countQb)
        .mockReturnValueOnce(dataQb);
      await service.list(plainToInstance(QueryPermissionsDto, dto));
      return countQb as MockQueryBuilder;
    };

    it('escapes LIKE metacharacters so "100%_x" is matched literally', async () => {
      const qb = await run({ search: '100%_x\\y' });
      const [, params] = qb.andWhere.mock.calls.find((c) => String(c[0]).includes('ILIKE'))!;
      expect(params).toEqual({ s: '%100\\%\\_x\\\\y%' });
    });

    it('maps the "uncategorized" module card onto NULL modules (it used to match nothing)', async () => {
      const qb = await run({ module: 'uncategorized' });
      const call = qb.andWhere.mock.calls.find((c) => String(c[0]).includes('IS NULL'))!;
      expect(call[0]).toContain('p.module IS NULL');
    });

    it('expands a risk list into a parameterised IN (high,critical KPI parity)', async () => {
      const qb = await run({ risk: 'high,critical' });
      expect(qb.andWhere).toHaveBeenCalledWith('p.risk_level IN (:...risks)', {
        risks: ['high', 'critical'],
      });
    });

    it('filters a real module by equality', async () => {
      const qb = await run({ module: 'billing' });
      expect(qb.andWhere).toHaveBeenCalledWith('p.module = :module', { module: 'billing' });
    });
  });

  describe('listRoles', () => {
    it('is capped, ordered deterministically and scope/search filterable', async () => {
      const qb = createMockQueryBuilder();
      qb.getRawMany.mockResolvedValue([
        { id: 'r1', name: 'Owner', slug: 'owner', isSystem: true, tenantId: null, permissionCount: '9', userCount: '4' },
        { id: 'r2', name: 'Custom: Sara', slug: 'custom-1', isSystem: false, tenantId: 't1', permissionCount: '2', userCount: '1' },
      ]);
      roles.createQueryBuilder.mockReturnValueOnce(qb);

      const res = await service.listRoles(
        Object.assign(new QueryRolesDto(), { scope: 'tenant', search: 'sa_ra', limit: 25 }),
      );

      expect(qb.limit).toHaveBeenCalledWith(25);
      expect(qb.andWhere).toHaveBeenCalledWith('r."tenantId" IS NOT NULL');
      const [, params] = qb.andWhere.mock.calls.find((c) => String(c[0]).includes('ILIKE'))!;
      expect(params).toEqual({ rs: '%sa\\_ra%' });
      expect(res.map((r) => [r.id, r.scope, r.userCount, r.permissionCount])).toEqual([
        ['r1', 'platform', 4, 9],
        ['r2', 'tenant', 1, 2],
      ]);
    });

    it('counts via correlated subqueries restricted to active, non-deleted users', async () => {
      const qb = createMockQueryBuilder();
      qb.getRawMany.mockResolvedValue([]);
      roles.createQueryBuilder.mockReturnValueOnce(qb);
      await service.listRoles();
      const selects = (qb as MockQueryBuilder).addSelect.mock.calls.map((c) => String(c[0])).join('\n');
      expect(selects).toContain('u.deleted_at IS NULL');
      expect(selects).toContain('u.is_active = true');
      expect((qb as MockQueryBuilder).groupBy).not.toHaveBeenCalled();
    });
  });

  describe('roleDetails', () => {
    it('returns the role with its permission set and counts only (no user rows)', async () => {
      const summaryQb = createMockQueryBuilder();
      summaryQb.getRawOne.mockResolvedValue({
        id: 'r1', name: 'Doctor', slug: 'doctor', isSystem: true, tenantId: null, permissionCount: '1', userCount: '7',
      });
      roles.createQueryBuilder.mockReturnValueOnce(summaryQb);
      roles.findOne.mockResolvedValueOnce({ id: 'r1', description: 'Clinician' });
      const permsQb = createMockQueryBuilder();
      permsQb.getRawMany.mockResolvedValue([
        { id: 'p1', slug: 'a.read', name: 'Read', module: 'a', description: null, risk: 'low', scope: 'tenant', deprecated: false },
      ]);
      perms.createQueryBuilder.mockReturnValueOnce(permsQb);

      const res = await service.roleDetails('r1');

      expect(res).toMatchObject({
        id: 'r1', slug: 'doctor', scope: 'platform', userCount: 7, description: 'Clinician',
      });
      expect(res.permissions).toEqual([
        expect.objectContaining({ slug: 'a.read', risk: 'low', description: null }),
      ]);
    });

    it('404s for an unknown or soft-deleted role', async () => {
      const qb = createMockQueryBuilder();
      qb.getRawOne.mockResolvedValue(undefined);
      roles.createQueryBuilder.mockReturnValueOnce(qb);
      await expect(service.roleDetails('nope')).rejects.toMatchObject({
        code: ErrorCode.ROLE_NOT_FOUND,
      });
    });
  });
});
