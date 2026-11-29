import { ResourceCatalogAdminService } from './resource-catalog-admin.service';
import { ErrorCode } from '../../common/errors';

const ACTOR = { id: 'admin-1', email: 'admin@example.com' };

function catalogItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cat-1',
    item_key: 'branches',
    kind: 'capacity',
    unit_label: 'branch',
    unit_size: '1',
    unit_price_minor: '0',
    currency: 'SAR',
    min_quantity: 1,
    max_quantity: null,
    is_active: false,
    sort_order: 0,
    ...overrides,
  };
}

describe('ResourceCatalogAdminService (Phase 2.1 — plan §19/§21)', () => {
  let catalog: { find: jest.Mock; findOne: jest.Mock; save: jest.Mock; create: jest.Mock };
  let events: { save: jest.Mock; create: jest.Mock; findAndCount: jest.Mock };
  let packages: { find: jest.Mock; findOne: jest.Mock; save: jest.Mock; create: jest.Mock; count: jest.Mock };
  let plans: { find: jest.Mock };
  let limitStatus: { coverage: jest.Mock };
  let tenantContext: { getUser: jest.Mock };
  let service: ResourceCatalogAdminService;

  beforeEach(() => {
    catalog = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      save: jest.fn(async (e: any) => e),
      create: jest.fn((d: any) => d),
    };
    events = {
      save: jest.fn(async (e: any) => e),
      create: jest.fn((d: any) => d),
      findAndCount: jest.fn().mockResolvedValue([[], 0]),
    };
    packages = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      save: jest.fn(async (e: any) => ({ id: 'pkg-new', ...e })),
      create: jest.fn((d: any) => d),
      count: jest.fn().mockResolvedValue(1),
    };
    plans = { find: jest.fn().mockResolvedValue([]) };
    limitStatus = { coverage: jest.fn().mockReturnValue({ finite: 1, unlimited: 0, notConfigured: 0, total: 1 }) };
    tenantContext = { getUser: jest.fn().mockReturnValue(ACTOR) };

    service = new ResourceCatalogAdminService(
      catalog as never,
      events as never,
      packages as never,
      plans as never,
      limitStatus as never,
      tenantContext as never,
    );
  });

  describe('history', () => {
    it('paginates with defaults and orders newest-first', async () => {
      const rows = [{ id: 'evt-1' }];
      events.findAndCount.mockResolvedValueOnce([rows, 1]);

      const result = await service.history({ page: 1, limit: 20 });

      expect(events.findAndCount).toHaveBeenCalledWith({
        where: {},
        order: { created_at: 'DESC' },
        skip: 0,
        take: 20,
      });
      expect(result).toEqual({ data: rows, total: 1, page: 1, limit: 20 });
    });

    it('scopes to one item when itemKey is given', async () => {
      await service.history({ itemKey: 'branches', page: 2, limit: 10 });
      expect(events.findAndCount).toHaveBeenCalledWith({
        where: { item_key: 'branches' },
        order: { created_at: 'DESC' },
        skip: 10,
        take: 10,
      });
    });
  });

  describe('listAll', () => {
    it('lists ONLY the offered add-ons, stable order, each with its live packages', async () => {
      catalog.find.mockResolvedValueOnce([
        catalogItem({ item_key: 'AI_TOKENS', unit_label: 'tokens_1k' }),
        catalogItem({ item_key: 'storageBytes', unit_label: 'megabyte' }),
      ]);
      packages.find.mockResolvedValueOnce([
        { id: 'p1', item_key: 'AI_TOKENS', quantity: '50000', total_price_minor: '30000' },
        { id: 'p2', item_key: 'storageBytes', quantity: '100', total_price_minor: '50000' },
      ]);

      const result = await service.listAll();

      const where = catalog.find.mock.calls[0][0].where.item_key;
      expect(where._value).toEqual([
        'AI_TOKENS',
        'APPOINTMENTS',
        'branches',
        'CAMPAIGNS',
        'employees',
        'INVOICES',
        'storageBytes',
        'whatsappNumbers',
      ]);
      expect(catalog.find.mock.calls[0][0].order).toEqual({ sort_order: 'ASC', item_key: 'ASC' });
      expect(result[0].packages.map((p) => p.id)).toEqual(['p1']);
      expect(result[0].package_unit).toBe('token');
      expect(result[1].packages.map((p) => p.id)).toEqual(['p2']);
      expect(result[1].package_unit).toBe('gigabyte');
    });
  });

  describe('getByKey', () => {
    it('404s for a removed add-on type without touching the DB (customers, WhatsApp, …)', async () => {
      for (const key of ['customers', 'WHATSAPP_MESSAGES', 'uploadedFiles', 'knowledgeBaseFiles', 'trainingFiles']) {
        await expect(service.getByKey(key)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      }
      expect(catalog.findOne).not.toHaveBeenCalled();
    });

    it('404s for an unknown item', async () => {
      catalog.findOne.mockResolvedValueOnce(null);
      await expect(service.getByKey('nope')).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });
  });

  describe('coverageFor', () => {
    it('404s when the item has no sellable-resource registry entry', async () => {
      await expect(service.coverageFor('not_a_real_item')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    });

    it('delegates to PlanLimitStatusService.coverage with only ACTIVE plans', async () => {
      plans.find.mockResolvedValueOnce([{ id: 'p1' }]);
      await service.coverageFor('branches');
      expect(plans.find).toHaveBeenCalledWith({ where: { is_active: true } });
      expect(limitStatus.coverage).toHaveBeenCalledWith([{ id: 'p1' }], 'max_branches');
    });
  });

  describe('updatePrice (display order only — prices live on packages)', () => {
    it('updates sort_order and records ONE change event', async () => {
      catalog.findOne.mockResolvedValueOnce(catalogItem());
      const result = await service.updatePrice('branches', { sortOrder: 4 });
      expect(result.sort_order).toBe(4);
      expect(result.updatedBy).toEqual({ id: 'admin-1' });
      expect(events.create).toHaveBeenCalledWith(
        expect.objectContaining({ field: 'sort_order', from_value: '0', to_value: '4' }),
      );
    });

    it('ignores legacy unit-price input entirely (the DTO no longer carries it)', async () => {
      catalog.findOne.mockResolvedValueOnce(catalogItem({ sort_order: 3 }));
      const result = await service.updatePrice('branches', { unitPriceMinor: 5000 } as never);
      expect(result.unit_price_minor).toBe('0');
      expect(catalog.save).not.toHaveBeenCalled();
      expect(events.save).not.toHaveBeenCalled();
    });
  });

  describe('createPackage — quantity + total price set directly by the admin', () => {
    it.each([
      ['APPOINTMENTS', 1000, 500_000],
      ['AI_TOKENS', 50_000, 30_000],
      ['branches', 5, 200_000],
      ['CAMPAIGNS', 100, 150_000],
      ['employees', 20, 250_000],
      ['storageBytes', 100, 50_000],
    ])('%s: stores %d for exactly %d minor — no unit price, nothing derived', async (key, qty, total) => {
      catalog.findOne.mockResolvedValueOnce(catalogItem({ item_key: key, currency: 'EGP' }));

      const pkg = await service.createPackage(key as string, {
        quantity: qty as number,
        totalPriceMinor: total as number,
      });

      expect(pkg.quantity).toBe(String(qty));
      expect(pkg.total_price_minor).toBe(String(total));
      expect(pkg.currency).toBe('EGP'); // defaults to the add-on currency
      expect(pkg.item_key).toBe(key);
      expect(pkg.updatedBy).toEqual({ id: 'admin-1' });
      expect(events.create).toHaveBeenCalledWith(
        expect.objectContaining({ item_key: key, field: 'package_created' }),
      );
    });

    it('lets the same add-on carry different prices for different quantities (no proportionality enforced)', async () => {
      catalog.findOne.mockResolvedValue(catalogItem({ item_key: 'APPOINTMENTS' }));
      const small = await service.createPackage('APPOINTMENTS', { quantity: 1000, totalPriceMinor: 500_000 });
      const big = await service.createPackage('APPOINTMENTS', { quantity: 10_000, totalPriceMinor: 1_000_000, currency: 'EGP' });
      expect(small.total_price_minor).toBe('500000');
      expect(big.total_price_minor).toBe('1000000');
      expect(big.currency).toBe('EGP');
    });

    it.each([
      [0, 100],
      [-5, 100],
      [10, 0],
      [10, -1],
      [1.5, 100],
    ])('refuses quantity=%p price=%p', async (qty, total) => {
      catalog.findOne.mockResolvedValueOnce(catalogItem());
      await expect(
        service.createPackage('branches', { quantity: qty, totalPriceMinor: total }),
      ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
      expect(packages.save).not.toHaveBeenCalled();
    });

    it('refuses a storage size whose byte count would overflow a safe integer', async () => {
      catalog.findOne.mockResolvedValueOnce(catalogItem({ item_key: 'storageBytes' }));
      await expect(
        service.createPackage('storageBytes', { quantity: 10_000_000, totalPriceMinor: 100 }),
      ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    });

    it('refuses to add a package to a removed add-on type (404)', async () => {
      await expect(
        service.createPackage('customers', { quantity: 10, totalPriceMinor: 100 }),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(packages.save).not.toHaveBeenCalled();
    });

    it('maps a duplicate live (add-on, quantity, currency) to 409', async () => {
      catalog.findOne.mockResolvedValueOnce(catalogItem());
      packages.save.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: '23505' }));
      await expect(
        service.createPackage('branches', { quantity: 5, totalPriceMinor: 100 }),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    });
  });

  describe('updatePackage / archivePackage', () => {
    const live = () => ({
      id: 'pkg-1',
      item_key: 'branches',
      quantity: '5',
      total_price_minor: '200000',
      currency: 'SAR',
      is_active: true,
      sort_order: 0,
      archived_at: null,
    });

    it('changes quantity and total independently and audits before/after', async () => {
      packages.findOne.mockResolvedValueOnce(live());
      catalog.findOne.mockResolvedValueOnce(catalogItem());

      const saved = await service.updatePackage('pkg-1', { totalPriceMinor: 180_000 });

      expect(saved.quantity).toBe('5');
      expect(saved.total_price_minor).toBe('180000');
      expect(events.create).toHaveBeenCalledWith(
        expect.objectContaining({
          field: 'package_updated',
          from_value: '5 for 200000 SAR minor (active)',
          to_value: '5 for 180000 SAR minor (active)',
        }),
      );
    });

    it('refuses a non-positive price on update', async () => {
      packages.findOne.mockResolvedValueOnce(live());
      catalog.findOne.mockResolvedValueOnce(catalogItem());
      await expect(service.updatePackage('pkg-1', { totalPriceMinor: 0 })).rejects.toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
      });
      expect(packages.save).not.toHaveBeenCalled();
    });

    it('404s an archived/unknown package', async () => {
      packages.findOne.mockResolvedValueOnce(null);
      await expect(service.updatePackage('nope', { quantity: 2 })).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    });

    it('archives softly (never a hard delete) and audits it', async () => {
      const pkg = live();
      packages.findOne.mockResolvedValueOnce(pkg);
      catalog.findOne.mockResolvedValueOnce(catalogItem());

      await service.archivePackage('pkg-1');

      expect(packages.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'pkg-1', is_active: false, archived_at: expect.any(Date) }),
      );
      expect(events.create).toHaveBeenCalledWith(
        expect.objectContaining({ field: 'package_archived' }),
      );
    });
  });

  describe('setActive(true) — the publish gate', () => {
    it('activates when it has a live package, is sellable, and covered by at least one active plan', async () => {
      catalog.findOne.mockResolvedValueOnce(catalogItem());
      limitStatus.coverage.mockReturnValueOnce({ finite: 2, unlimited: 1, notConfigured: 2, total: 5 });

      const result = await service.setActive('branches', true);

      expect(result.is_active).toBe(true);
      expect(events.save).toHaveBeenCalledWith(
        expect.objectContaining({ field: 'is_active', from_value: 'false', to_value: 'true' }),
      );
    });

    it('refuses (404) a removed add-on type', async () => {
      await expect(service.setActive('customers', true)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    });

    it('refuses (422) storage while its pricing decision is pending (blocked)', async () => {
      catalog.findOne.mockResolvedValueOnce(catalogItem({ item_key: 'storageBytes' }));
      await expect(service.setActive('storageBytes', true)).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });

    it('refuses (422) an add-on with no active package', async () => {
      catalog.findOne.mockResolvedValueOnce(catalogItem());
      packages.count.mockResolvedValueOnce(0);
      await expect(service.setActive('branches', true)).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });

    it("refuses (422) when NO active plan has a Finite limit for the item's column", async () => {
      catalog.findOne.mockResolvedValueOnce(catalogItem());
      limitStatus.coverage.mockReturnValueOnce({ finite: 0, unlimited: 3, notConfigured: 2, total: 5 });
      await expect(service.setActive('branches', true)).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });

    it('is a no-op (still re-validates, but no duplicate event) when already active', async () => {
      catalog.findOne.mockResolvedValueOnce(catalogItem({ is_active: true }));
      const result = await service.setActive('branches', true);
      expect(result.is_active).toBe(true);
      expect(events.save).not.toHaveBeenCalled();
    });
  });

  describe('setActive(false)', () => {
    it('is always allowed, regardless of packages/coverage — availability is never frozen', async () => {
      catalog.findOne.mockResolvedValueOnce(catalogItem({ is_active: true }));
      packages.count.mockResolvedValueOnce(0);
      const result = await service.setActive('branches', false);
      expect(result.is_active).toBe(false);
      expect(limitStatus.coverage).not.toHaveBeenCalled();
    });
  });
});
