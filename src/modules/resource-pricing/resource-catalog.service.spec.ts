import { ResourceCatalogService } from './resource-catalog.service';
import { ErrorCode } from '../../common/errors';

describe('ResourceCatalogService (owner catalog — six offered add-ons, packages)', () => {
  let catalog: { find: jest.Mock; findOne: jest.Mock };
  let packages: { find: jest.Mock; findOne: jest.Mock };
  let service: ResourceCatalogService;

  beforeEach(() => {
    catalog = { find: jest.fn(), findOne: jest.fn() };
    packages = { find: jest.fn().mockResolvedValue([]), findOne: jest.fn() };
    service = new ResourceCatalogService(catalog as never, packages as never);
  });

  describe('listActive', () => {
    it('queries only active, offered add-ons and drops those without a buyable package', async () => {
      catalog.find.mockResolvedValueOnce([
        { item_key: 'branches', is_active: true },
        { item_key: 'APPOINTMENTS', is_active: true },
      ]);
      packages.find.mockResolvedValueOnce([{ id: 'p1', item_key: 'branches' }]);

      const result = await service.listActive();

      const where = catalog.find.mock.calls[0][0].where;
      expect(where.is_active).toBe(true);
      expect(where.item_key._value).toEqual([
        'AI_TOKENS', 'APPOINTMENTS', 'branches', 'CAMPAIGNS', 'employees', 'INVOICES', 'storageBytes',
        'whatsappNumbers',
      ]);
      expect(result.map((r) => r.item_key)).toEqual(['branches']);
      expect(result[0].packages).toEqual([{ id: 'p1', item_key: 'branches' }]);
      expect(result[0].package_unit).toBe('branch');
    });

    it('returns [] without querying packages when nothing is active', async () => {
      catalog.find.mockResolvedValueOnce([]);
      expect(await service.listActive()).toEqual([]);
      expect(packages.find).not.toHaveBeenCalled();
    });
  });

  describe('getActiveByKey', () => {
    it('returns the active add-on with its packages', async () => {
      catalog.findOne.mockResolvedValueOnce({ item_key: 'branches', is_active: true });
      const result = await service.getActiveByKey('branches');
      expect(catalog.findOne).toHaveBeenCalledWith({ where: { item_key: 'branches', is_active: true } });
      expect(result.packages).toEqual([]);
    });

    it('404s when not found or inactive', async () => {
      catalog.findOne.mockResolvedValueOnce(null);
      await expect(service.getActiveByKey('branches')).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });

    it('404s a removed add-on type without reading the DB', async () => {
      await expect(service.getActiveByKey('WHATSAPP_MESSAGES')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(catalog.findOne).not.toHaveBeenCalled();
    });
  });

  describe('getBuyablePackage', () => {
    it('returns the active package with its active add-on', async () => {
      packages.findOne.mockResolvedValueOnce({ id: 'p1', item_key: 'branches' });
      catalog.findOne.mockResolvedValueOnce({ item_key: 'branches', is_active: true });
      const { item, pkg } = await service.getBuyablePackage('p1');
      expect(pkg.id).toBe('p1');
      expect(item.item_key).toBe('branches');
    });

    it('404s an inactive/archived/unknown package', async () => {
      packages.findOne.mockResolvedValueOnce(null);
      await expect(service.getBuyablePackage('p1')).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });

    it('404s a package whose add-on is inactive', async () => {
      packages.findOne.mockResolvedValueOnce({ id: 'p1', item_key: 'branches' });
      catalog.findOne.mockResolvedValueOnce(null);
      await expect(service.getBuyablePackage('p1')).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });

    it('404s a package of a removed add-on type', async () => {
      packages.findOne.mockResolvedValueOnce({ id: 'p1', item_key: 'customers' });
      await expect(service.getBuyablePackage('p1')).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(catalog.findOne).not.toHaveBeenCalled();
    });
  });
});
