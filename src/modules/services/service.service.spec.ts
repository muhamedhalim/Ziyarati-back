import { Test } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, In } from 'typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ServiceService } from './service.service';
import { ServiceCategoryService } from './service-category.service';
import { Service, PricingType } from '../../entities/Services/Service';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { StaffService as StaffServiceEntity } from '../../entities/Staff/StaffService';
import { ErrorCode } from '../../common/errors';
import {
  createMockRepository,
  createMockEntityManager,
  createMockDataSource,
  MockRepository,
  createMockQueryBuilder,
} from '../../../test/utils/mock-factories';

const T = 'tenant-1';

/**
 * Catalogue CRUD behaviour (TST-02). The slug race lives in service-slug.spec.ts;
 * this pins the rules a clinic relies on: unique names, usable categories, safe
 * deletion, and that every read and write is scoped to the caller's tenant.
 */
describe('ServiceService', () => {
  let svc: ServiceService;
  let services: MockRepository;
  let appointmentServices: MockRepository;
  let staffServices: MockRepository;
  let categories: { findOneOrThrow: jest.Mock; idsWithSubcategories: jest.Mock; count: jest.Mock };
  let dataSource: ReturnType<typeof createMockDataSource>;

  beforeEach(async () => {
    services = createMockRepository();
    appointmentServices = createMockRepository();
    staffServices = createMockRepository();
    categories = {
      findOneOrThrow: jest.fn().mockResolvedValue({ id: 'cat-1', is_active: true }),
      idsWithSubcategories: jest.fn().mockResolvedValue(['cat-1', 'cat-sub']),
      count: jest.fn().mockResolvedValue(3),
    };
    dataSource = createMockDataSource(createMockEntityManager());
    const mod = await Test.createTestingModule({
      providers: [
        ServiceService,
        { provide: getRepositoryToken(Service), useValue: services },
        { provide: getRepositoryToken(AppointmentServiceEntity), useValue: appointmentServices },
        { provide: getRepositoryToken(StaffServiceEntity), useValue: staffServices },
        { provide: ServiceCategoryService, useValue: categories },
        { provide: DataSource, useValue: dataSource },
        { provide: EventEmitter2, useValue: events },
      ],
    }).compile();
    svc = mod.get(ServiceService);
  });

  const events = { emit: jest.fn() };
  beforeEach(() => events.emit.mockClear());

  const existing = (over: Record<string, unknown> = {}) => ({
    id: 's1',
    name: 'Cleaning',
    is_active: true,
    ...over,
  });

  describe('catalog change announcements', () => {
    it('announces an activation change after saving it', async () => {
      services.findOne.mockResolvedValue(existing());
      await svc.setActive(T, 's1', false);
      expect(events.emit).toHaveBeenCalledWith('clinic.service_changed', {
        tenantId: T,
        id: 's1',
      });
      expect(services.save.mock.invocationCallOrder[0]).toBeLessThan(
        events.emit.mock.invocationCallOrder[0],
      );
    });

    it('announces nothing when a delete is refused', async () => {
      services.findOne.mockResolvedValue(existing());
      appointmentServices.count.mockResolvedValueOnce(1);
      await expect(svc.remove(T, 's1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('refuses a duplicate name in the same clinic', async () => {
      services.findOne.mockResolvedValueOnce(existing());
      await expect(
        svc.create(T, { name: 'Cleaning', durationMinutes: 30 } as never),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
      expect(services.save).not.toHaveBeenCalled();
    });

    it('refuses an inactive category (422) and a foreign one (404 from the category service)', async () => {
      services.findOne.mockResolvedValueOnce(null);
      categories.findOneOrThrow.mockResolvedValueOnce({ id: 'c', is_active: false });
      await expect(
        svc.create(T, { name: 'X', durationMinutes: 30, categoryId: 'c' } as never),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });

      services.findOne.mockResolvedValueOnce(null);
      categories.findOneOrThrow.mockRejectedValueOnce(
        Object.assign(new Error('nf'), { code: ErrorCode.NOT_FOUND }),
      );
      await expect(
        svc.create(T, { name: 'Y', durationMinutes: 30, categoryId: 'other-tenant-cat' } as never),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(categories.findOneOrThrow).toHaveBeenLastCalledWith(T, 'other-tenant-cat');
      expect(services.save).not.toHaveBeenCalled();
    });

    it('stamps the tenant from context, defaults to FIXED pricing and active, and maps camelCase to columns', async () => {
      services.findOne.mockResolvedValueOnce(null); // name unique
      services.save.mockResolvedValueOnce({ id: 's9' });
      services.findOne.mockResolvedValueOnce({ id: 's9' }); // findOneOrThrow
      await svc.create(T, { name: 'Whitening', durationMinutes: 45, basePrice: 120 } as never);
      expect(services.create).toHaveBeenCalledWith(
        expect.objectContaining({
          tenant: { id: T },
          name: 'Whitening',
          duration_minutes: 45,
          base_price: 120,
          pricing_type: PricingType.FIXED,
          is_active: true,
        }),
      );
    });
  });

  describe('recalls (T072)', () => {
    it('a new service has recalls off; a create may set both fields', async () => {
      // name-unique check finds nothing, the final re-read finds the row
      services.findOne.mockImplementation((o: { where?: { name?: string } }) =>
        Promise.resolve(o?.where?.name ? null : { id: 's9' }),
      );
      services.save.mockResolvedValue({ id: 's9' });
      await svc.create(T, { name: 'A', durationMinutes: 30 } as never);
      expect(services.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ recall_enabled: false, recall_interval_days: null }),
      );
      await svc.create(T, {
        name: 'B',
        durationMinutes: 30,
        recallEnabled: true,
        recallIntervalDays: 180,
      } as never);
      expect(services.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ recall_enabled: true, recall_interval_days: 180 }),
      );
    });

    it('turning recalls on without an interval is refused', async () => {
      services.findOne.mockResolvedValue(existing());
      await expect(
        svc.update(T, 's1', { recallEnabled: true } as never),
      ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
      expect(services.save).not.toHaveBeenCalled();
    });

    it('an update merges with what the service has; clearing the interval switches recalls off', async () => {
      services.findOne.mockResolvedValue(
        existing({ recall_enabled: true, recall_interval_days: 90 }),
      );
      await svc.update(T, 's1', { recallIntervalDays: 365 } as never);
      expect(services.save.mock.calls[0][0]).toMatchObject({
        recall_enabled: true,
        recall_interval_days: 365,
      });

      services.findOne.mockResolvedValue(
        existing({ recall_enabled: true, recall_interval_days: 90 }),
      );
      await svc.update(T, 's1', { recallIntervalDays: null } as never);
      expect(services.save.mock.calls[1][0]).toMatchObject({
        recall_enabled: false,
        recall_interval_days: null,
      });
    });

    it('an unrelated update leaves the recall columns alone', async () => {
      services.findOne.mockResolvedValue(
        existing({ recall_enabled: true, recall_interval_days: 90 }),
      );
      await svc.update(T, 's1', { basePrice: 5 } as never);
      expect(services.save.mock.calls[0][0]).toMatchObject({
        recall_enabled: true,
        recall_interval_days: 90,
      });
    });
  });

  describe('update', () => {
    it('is NOT_FOUND for a service of another clinic (lookup is tenant-scoped)', async () => {
      services.findOne.mockResolvedValueOnce(null);
      await expect(svc.update(T, 'foreign', { name: 'z' } as never)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(services.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'foreign', tenant: { id: T } } }),
      );
      expect(services.save).not.toHaveBeenCalled();
    });

    it('refuses renaming onto another service\'s name but allows keeping its own', async () => {
      services.findOne.mockResolvedValueOnce(existing()); // load
      services.findOne.mockResolvedValueOnce(existing({ id: 'other', name: 'Taken' })); // name check
      await expect(svc.update(T, 's1', { name: 'Taken' } as never)).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });

      services.findOne.mockReset();
      services.findOne.mockResolvedValue(existing());
      await expect(svc.update(T, 's1', { name: 'Cleaning' } as never)).resolves.toBeDefined();
    });

    it('applies only the supplied fields, and clears the category on an explicit null', async () => {
      const row = existing({ category: { id: 'cat-1' }, base_price: 10, duration_minutes: 20 });
      services.findOne.mockResolvedValue(row);
      await svc.update(T, 's1', { basePrice: 99, categoryId: null } as never);
      const saved = services.save.mock.calls[0][0];
      expect(saved.base_price).toBe(99);
      expect(saved.duration_minutes).toBe(20);
      expect(saved.category).toBeUndefined();
      expect(categories.findOneOrThrow).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    beforeEach(() => services.findOne.mockResolvedValue(existing()));

    it('blocks deletion while upcoming non-terminal appointments reference it', async () => {
      appointmentServices.count.mockResolvedValueOnce(2);
      await expect(svc.remove(T, 's1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { upcomingAppointments: 2 },
      });
      expect(services.softDelete).not.toHaveBeenCalled();
    });

    it('blocks deletion while staff are still assigned', async () => {
      staffServices.count.mockResolvedValueOnce(1);
      await expect(svc.remove(T, 's1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { staffAssignments: 1 },
      });
      expect(services.softDelete).not.toHaveBeenCalled();
    });

    it('soft-deletes when nothing references it, counting only this clinic\'s rows', async () => {
      await expect(svc.remove(T, 's1')).resolves.toEqual({ id: 's1', deleted: true });
      expect(services.softDelete).toHaveBeenCalledWith('s1');
      expect(appointmentServices.count.mock.calls[0][0].where.tenant).toEqual({ id: T });
      expect(staffServices.count.mock.calls[0][0].where.tenant).toEqual({ id: T });
    });
  });

  describe('setActive', () => {
    it('flips the flag and saves', async () => {
      services.findOne.mockResolvedValue(existing({ is_active: true }));
      await svc.setActive(T, 's1', false);
      expect(services.save.mock.calls[0][0].is_active).toBe(false);
    });
  });

  describe('list', () => {
    const query = { page: 2, limit: 10, sortBy: 'name', sortOrder: 'ASC' } as never;

    it('is tenant-scoped, paginated, and breaks sort ties by id', async () => {
      services.findAndCount.mockResolvedValueOnce([[{ id: 'a' }], 11]);
      const res = await svc.list(T, query);
      const arg = services.findAndCount.mock.calls[0][0];
      expect(arg.where.tenant).toEqual({ id: T });
      expect(arg.skip).toBe(10);
      expect(arg.take).toBe(10);
      expect(arg.order).toEqual({ name: 'ASC', id: 'ASC' });
      expect(res).toMatchObject({ total: 11, page: 2, limit: 10 });
    });

    it('filtering by a main category includes its subcategories', async () => {
      await svc.list(T, { ...(query as object), categoryId: 'cat-1' } as never);
      expect(categories.idsWithSubcategories).toHaveBeenCalledWith(T, 'cat-1');
      expect(services.findAndCount.mock.calls[0][0].where.category).toEqual({
        id: In(['cat-1', 'cat-sub']),
      });
    });

    it('applies active / search / price / duration filters', async () => {
      await svc.list(T, {
        ...(query as object),
        isActive: false,
        search: 'clean',
        minPrice: 10,
        maxPrice: 50,
        minDuration: 15,
      } as never);
      const where = services.findAndCount.mock.calls[0][0].where;
      expect(where.is_active).toBe(false);
      expect(where.name).toBeDefined();
      expect(where.base_price).toBeDefined();
      expect(where.duration_minutes).toBeDefined();
    });
  });

  describe('available', () => {
    const run = async (dto: object, rows: unknown[] = []) => {
      const qb = createMockQueryBuilder();
      qb.getMany.mockResolvedValueOnce(rows);
      services.createQueryBuilder.mockReturnValueOnce(qb);
      const out = await svc.available(T, { limit: 50, ...dto } as never);
      const conditions = qb.andWhere.mock.calls.map((c: unknown[]) => c[0] as string);
      return { qb, out, conditions };
    };

    it('returns nothing when the staff member performs no services (never everything)', async () => {
      staffServices.find.mockResolvedValueOnce([]);
      await expect(svc.available(T, { staffId: 'st1' } as never)).resolves.toEqual([]);
      expect(services.createQueryBuilder).not.toHaveBeenCalled();
    });

    it("narrows to the staff member's services, active only, in this clinic", async () => {
      staffServices.find.mockResolvedValueOnce([{ service: { id: 'a' } }, { service: { id: 'b' } }]);
      const { qb, conditions } = await run({ staffId: 'st1' });
      expect(qb.where).toHaveBeenCalledWith('s."tenantId" = :tenantId', { tenantId: T });
      expect(conditions).toContain('s.is_active = true');
      expect(qb.andWhere).toHaveBeenCalledWith('s.id IN (:...staffServiceIds)', {
        staffServiceIds: ['a', 'b'],
      });
      expect(staffServices.find.mock.calls[0][0].where.tenant).toEqual({ id: T });
    });

    it('excludes services under a deselected category or a deselected main category; keeps uncategorised ones', async () => {
      const { qb, conditions } = await run({});
      expect(qb.leftJoin).toHaveBeenCalledWith('s.category', 'c');
      expect(qb.leftJoin).toHaveBeenCalledWith('c.parent', 'p');
      expect(conditions).toContain(
        '(c.id IS NULL OR (c.is_active = true AND (p.id IS NULL OR p.is_active = true)))',
      );
    });

    it('matches a main category with its subcategories (one SQL condition, no extra lookup)', async () => {
      const { qb } = await run({ categoryId: 'cat-1' });
      expect(qb.andWhere).toHaveBeenCalledWith('(c.id = :categoryId OR c.parent_id = :categoryId)', {
        categoryId: 'cat-1',
      });
      expect(categories.idsWithSubcategories).not.toHaveBeenCalled();
    });

    it('searches the name literally (LIKE wildcards escaped) and caps with LIMIT', async () => {
      const { qb } = await run({ search: ' 50%_off ', limit: 7 });
      expect(qb.andWhere).toHaveBeenCalledWith('s.name ILIKE :search', { search: '%50\\%\\_off%' });
      expect(qb.limit).toHaveBeenCalledWith(7);
      expect(qb.take).not.toHaveBeenCalled();
    });

    it('returns pricing type, category path and the offer-aware price', async () => {
      const { out } = await run({}, [
        {
          id: 'a', name: 'Cut', duration_minutes: 30, pricing_type: 'FIXED', base_price: '100.00',
          promo_price: null, promo_starts_at: null, promo_ends_at: null,
          category: { id: 's1', name: 'Sub', parent_id: 'm1', parent: { id: 'm1', name: 'Main' } },
        },
      ]);
      expect(out[0]).toMatchObject({
        pricing_type: 'FIXED',
        effective_price: 100,
        category: { id: 's1', parent: { id: 'm1', name: 'Main' } },
      });
    });

    // Audit S-04: the staff booking selector applies the branch catalogue rule.
    it('with a branchId: only what the branch offers, priced at its branch price (no offer on top)', async () => {
      const now = Date.now();
      const row = (id: string) => ({
        id, name: id, duration_minutes: 30, pricing_type: 'FIXED', base_price: '100.00',
        promo_price: '80.00',
        promo_starts_at: new Date(now - 86_400_000),
        promo_ends_at: new Date(now + 86_400_000),
      });
      dataSource.query.mockResolvedValueOnce([
        { serviceId: 'a', branchId: 'b1', price: '150.00' },
      ]);
      const { qb, out } = await run({ branchId: 'b1' }, [row('a'), row('b')]);

      expect(qb.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('bc_pr."branchId" = :branchId'),
        { branchId: 'b1' },
      );
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(sql).toContain('"tenantId" = $1');
      expect(params).toEqual([T, ['a', 'b']]);
      // a: the branch price governs, as at booking; b: its own (promo) price.
      expect(out.map((s: any) => [s.id, s.effective_price, !!s.promotion])).toEqual([
        ['a', 150, false],
        ['b', 80, true],
      ]);
    });
  });

  describe('stats', () => {
    it('derives inactive from total and active', async () => {
      services.count.mockResolvedValueOnce(10).mockResolvedValueOnce(7);
      await expect(svc.stats(T)).resolves.toEqual({
        total: 10,
        active: 7,
        inactive: 3,
        categories: 3,
      });
    });
  });
});
