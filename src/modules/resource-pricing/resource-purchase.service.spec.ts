import { ResourcePurchaseService } from './resource-purchase.service';
import { ErrorCode } from '../../common/errors';

const TENANT = 't1';
const ACTOR = { id: 'user-1', email: 'owner@example.com' };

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
    is_active: true,
    ...overrides,
  };
}

function pkg(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pkg-1',
    item_key: 'branches',
    quantity: '5',
    total_price_minor: '200000',
    currency: 'EGP',
    is_active: true,
    archived_at: null,
    ...overrides,
  };
}

function subscriptionWithPlan(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub-1',
    plan: { id: 'plan-1', max_branches: 5, max_storage_bytes: '1073741824', limit_declarations: null },
    ...overrides,
  };
}

describe('ResourcePurchaseService (2026-11-18 — package checkout, snapshot, no client price)', () => {
  let purchases: { findOne: jest.Mock; findAndCount: jest.Mock };
  let subscriptions: { findOne: jest.Mock };
  let dataSource: { transaction: jest.Mock; query: jest.Mock };
  let txRepo: { create: jest.Mock; save: jest.Mock };
  let catalogService: { getBuyablePackage: jest.Mock };
  let limitStatus: { resolve: jest.Mock };
  let paymentService: { create: jest.Mock };
  let service: ResourcePurchaseService;

  const buyable = (item = catalogItem(), p = pkg()) =>
    catalogService.getBuyablePackage.mockResolvedValueOnce({ item, pkg: p });

  beforeEach(() => {
    purchases = { findOne: jest.fn().mockResolvedValue(null), findAndCount: jest.fn() };
    subscriptions = { findOne: jest.fn().mockResolvedValue(subscriptionWithPlan()) };
    txRepo = {
      create: jest.fn((d: any) => d),
      save: jest.fn(async (e: any) => ({ id: 'purchase-1', ...e })),
    };
    dataSource = {
      transaction: jest.fn(async (cb: any) => cb({ getRepository: () => txRepo })),
      query: jest.fn().mockResolvedValue([]),
    };
    catalogService = {
      getBuyablePackage: jest.fn().mockResolvedValue({ item: catalogItem(), pkg: pkg() }),
    };
    limitStatus = { resolve: jest.fn().mockReturnValue('finite') };
    paymentService = {
      create: jest.fn().mockResolvedValue({
        payment: { id: 'pay-1', status: 'pending', gateway_payment_id: 'gw-1' },
        redirectUrl: 'https://pay.example/1',
      }),
    };

    service = new ResourcePurchaseService(
      purchases as never,
      subscriptions as never,
      dataSource as never,
      catalogService as never,
      limitStatus as never,
      paymentService as never,
    );
  });

  describe('preview', () => {
    it('returns the package total EXACTLY as the admin set it, plus the resulting limit', async () => {
      const result = await service.preview(TENANT, { packageId: 'pkg-1' });
      expect(catalogService.getBuyablePackage).toHaveBeenCalledWith('pkg-1');
      expect(result).toMatchObject({
        itemKey: 'branches',
        packageId: 'pkg-1',
        packageUnit: 'branch',
        packageQuantity: 5,
        totalMinor: 200000,
        deltaUnits: 5,
        currency: 'EGP',
        currentLimit: 5,
        resultingLimit: 10,
        currentLimitStatus: 'finite',
      });
    });

    it.each([
      ['AI_TOKENS', 'credit', '50000', '30000', 50000, 'token'],
      ['APPOINTMENTS', 'credit', '1000', '500000', 1000, 'appointment'],
      ['CAMPAIGNS', 'credit', '100', '150000', 100, 'campaign'],
      ['employees', 'capacity', '20', '250000', 20, 'seat'],
      ['storageBytes', 'capacity', '100', '50000', 100 * 1_073_741_824, 'gigabyte'],
    ])('%s: price is the package total; delta converts the quantity unit only', async (key, kind, qty, total, delta, unit) => {
      buyable(catalogItem({ item_key: key, kind }), pkg({ item_key: key, quantity: qty, total_price_minor: total }));
      const result = await service.preview(TENANT, { packageId: 'pkg-1' });
      expect(result.totalMinor).toBe(Number(total));
      expect(result.deltaUnits).toBe(delta);
      expect(result.packageUnit).toBe(unit);
    });

    it("refuses when the TENANT'S OWN plan already has this limit set to unlimited", async () => {
      limitStatus.resolve.mockReturnValueOnce('unlimited');
      await expect(service.preview(TENANT, { packageId: 'pkg-1' })).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });

    it("refuses when the TENANT'S OWN plan has this limit not configured", async () => {
      limitStatus.resolve.mockReturnValueOnce('not_configured');
      await expect(service.preview(TENANT, { packageId: 'pkg-1' })).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });

    it('refuses when the tenant has no active subscription', async () => {
      subscriptions.findOne.mockResolvedValueOnce(null);
      await expect(service.preview(TENANT, { packageId: 'pkg-1' })).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });

    it('propagates the 404 for an unavailable package', async () => {
      catalogService.getBuyablePackage.mockRejectedValueOnce(
        Object.assign(new Error('nope'), { code: ErrorCode.NOT_FOUND }),
      );
      await expect(service.preview(TENANT, { packageId: 'pkg-x' })).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    });
  });

  describe('create', () => {
    it('snapshots the package (quantity, total, provenance) and charges exactly its total', async () => {
      const result = await service.create(TENANT, { packageId: 'pkg-1', idempotencyKey: 'idem-1' }, ACTOR);

      expect(txRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          item_key: 'branches',
          package: { id: 'pkg-1' },
          package_quantity: '5',
          quantity: 1,
          unit_size: '5',
          unit_price_minor: '200000',
          total_minor: '200000',
          delta_units: '5',
          currency: 'EGP',
          status: 'payment_processing',
          idempotency_key: 'idem-1',
        }),
      );
      expect(paymentService.create).toHaveBeenCalledWith(
        TENANT,
        expect.objectContaining({ amount: 2000, currency: 'EGP', idempotencyKey: 'rp:purchase-1' }),
        { purpose: 'ADDON' },
      );
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE "resource_purchases"'),
        ['pay-1', 'gw-1', 'purchase-1'],
      );
      expect(result.redirectUrl).toBe('https://pay.example/1');
      expect(result.paymentStatus).toBe('pending');
    });

    it('ignores any client-sent price or quantity — only the package id is read', async () => {
      await service.create(
        TENANT,
        { packageId: 'pkg-1', idempotencyKey: 'idem-1', totalMinor: 1, quantity: 999 } as never,
        ACTOR,
      );
      expect(txRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ total_minor: '200000', delta_units: '5' }),
      );
    });

    it('sets purchasedBy/purchased_by_email from the actor', async () => {
      await service.create(TENANT, { packageId: 'pkg-1', idempotencyKey: 'idem-1' }, ACTOR);
      expect(txRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ purchasedBy: { id: 'user-1' }, purchased_by_email: 'owner@example.com' }),
      );
    });

    it('idempotent replay: the SAME key returns the existing purchase, no new row, no new charge', async () => {
      const existing = { id: 'purchase-existing', idempotency_key: 'idem-1', payment: null };
      purchases.findOne.mockResolvedValueOnce(existing);

      const result = await service.create(TENANT, { packageId: 'pkg-1', idempotencyKey: 'idem-1' }, ACTOR);

      expect(result.purchase).toBe(existing);
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(paymentService.create).not.toHaveBeenCalled();
    });

    it('lost the unique-key race → returns the winner, no second charge', async () => {
      dataSource.transaction.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: '23505' }));
      const winner = { id: 'purchase-winner', idempotency_key: 'idem-1', payment: null };
      purchases.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);

      const result = await service.create(TENANT, { packageId: 'pkg-1', idempotencyKey: 'idem-1' }, ACTOR);

      expect(result.purchase).toBe(winner);
      expect(paymentService.create).not.toHaveBeenCalled();
    });

    it("refuses when the tenant's own plan limit is not Finite, before touching the database", async () => {
      limitStatus.resolve.mockReturnValueOnce('unlimited');
      await expect(
        service.create(TENANT, { packageId: 'pkg-1', idempotencyKey: 'idem-1' }, ACTOR),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('refuses a package that does not belong to the add-on it resolved with (defence in depth)', async () => {
      buyable(catalogItem(), pkg({ item_key: 'employees' }));
      await expect(
        service.create(TENANT, { packageId: 'pkg-1', idempotencyKey: 'idem-1' }, ACTOR),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(paymentService.create).not.toHaveBeenCalled();
    });
  });

  describe('get', () => {
    it('404s for a purchase belonging to another tenant (or nonexistent)', async () => {
      purchases.findOne.mockResolvedValueOnce(null);
      await expect(service.get(TENANT, 'nope')).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });
  });

  describe('currentUsage — shared count rule, tenant-scoped', () => {
    it('counts branches, seats and server-measured storage bytes for THIS tenant only', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ n: '3' }])
        .mockResolvedValueOnce([{ n: '12' }])
        .mockResolvedValueOnce([{ n: '5368709120' }])
        .mockResolvedValueOnce([{ n: '2' }]);

      const result = await service.currentUsage(TENANT);

      expect(result).toEqual({
        branches: 3,
        employees: 12,
        storageBytes: 5368709120,
        whatsappNumbers: 2,
      });
      const sqls = dataSource.query.mock.calls.map((c) => c[0] as string);
      expect(sqls[0]).toMatch(/FROM "branches"[\s\S]*"deleted_at" IS NULL/);
      expect(sqls[1]).toMatch(/FROM "users"/);
      // Storage is the ledger (bytes the SERVER stored), never file_uploads.file_size.
      expect(sqls[2]).toMatch(/FROM "tenant_storage_objects"/);
      expect(sqls[2]).toMatch(/'RESERVED', 'LIVE'/);
      expect(sqls.join('\n')).not.toMatch(/file_uploads/);
      for (const call of dataSource.query.mock.calls) expect(call[1]).toEqual([TENANT]);
    });
  });
});
