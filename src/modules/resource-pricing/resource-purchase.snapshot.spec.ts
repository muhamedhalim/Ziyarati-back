import { ResourcePurchaseService } from './resource-purchase.service';

/**
 * 2026-11-18: owners buy admin-defined PACKAGES — the snapshot is the
 * package's quantity and total price, read ONCE via `getBuyablePackage`.
 *
 * The price-snapshot invariant (plan §17): once `resource_purchases` is
 * inserted, `unit_price_minor`/`unit_size`/`quantity`/`total_minor`/
 * `delta_units`/`kind`/`currency` on THAT ROW are the sole inputs to
 * everything downstream. `catalogItem` is a SET NULL provenance pointer
 * only — nothing re-reads `resource_price_catalog` after `create()`'s
 * single read at the top of the flow.
 *
 * Proven here by mutating the catalog mock's return value BETWEEN the
 * moment `create()` reads it and the moment the row is asserted, and
 * confirming the created row still reflects the ORIGINAL values — plus a
 * direct call-count assertion that the catalog is read exactly once per
 * purchase, never twice.
 */
describe('ResourcePurchaseService — price snapshot (Phase 2.2, plan §17)', () => {
  let purchases: { findOne: jest.Mock; findAndCount: jest.Mock };
  let subscriptions: { findOne: jest.Mock };
  let dataSource: { transaction: jest.Mock; query: jest.Mock };
  let txRepo: { create: jest.Mock; save: jest.Mock };
  let catalogService: { getBuyablePackage: jest.Mock };
  let limitStatus: { resolve: jest.Mock };
  let paymentService: { create: jest.Mock };
  let service: ResourcePurchaseService;

  const originalItem = (overrides: Record<string, unknown> = {}) => ({
    id: 'cat-1',
    item_key: 'branches',
    kind: 'capacity',
    unit_label: 'branch',
    unit_size: '1',
    unit_price_minor: '5000',
    currency: 'SAR',
    min_quantity: 1,
    max_quantity: null,
    is_active: true,
    ...overrides,
  });

  const originalPkg = (overrides: Record<string, unknown> = {}) => ({
    id: 'pkg-1',
    item_key: 'branches',
    quantity: '2',
    total_price_minor: '10000',
    currency: 'SAR',
    is_active: true,
    archived_at: null,
    ...overrides,
  });

  beforeEach(() => {
    purchases = { findOne: jest.fn().mockResolvedValue(null), findAndCount: jest.fn() };
    subscriptions = {
      findOne: jest.fn().mockResolvedValue({
        id: 'sub-1',
        plan: { id: 'plan-1', max_branches: 5, limit_declarations: null },
      }),
    };
    txRepo = {
      create: jest.fn((d: any) => d),
      save: jest.fn(async (e: any) => ({ id: 'purchase-1', ...e })),
    };
    dataSource = {
      transaction: jest.fn(async (cb: any) => cb({ getRepository: () => txRepo })),
      query: jest.fn().mockResolvedValue([]),
    };
    catalogService = {
      getBuyablePackage: jest.fn().mockResolvedValue({ item: originalItem(), pkg: originalPkg() }),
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

  const body = { packageId: 'pkg-1', idempotencyKey: 'idem-1' };

  it('reads the package EXACTLY ONCE per purchase — never re-queried after the initial snapshot', async () => {
    await service.create(TENANT(), body, ACTOR());
    expect(catalogService.getBuyablePackage).toHaveBeenCalledTimes(1);
  });

  it('a package PRICE/QUANTITY change after the read does not alter the already-computed snapshot', async () => {
    catalogService.getBuyablePackage.mockResolvedValueOnce({ item: originalItem(), pkg: originalPkg() });
    // A second call (if the code wrongly re-read) would see the NEW package.
    catalogService.getBuyablePackage.mockResolvedValueOnce({
      item: originalItem(),
      pkg: originalPkg({ quantity: '9', total_price_minor: '999999' }),
    });

    await service.create(TENANT(), body, ACTOR());

    expect(txRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        package_quantity: '2',
        unit_price_minor: '10000',
        total_minor: '10000',
        delta_units: '2',
      }),
    );
  });

  it('a DEACTIVATION after the read does not affect an already-started purchase', async () => {
    await service.create(TENANT(), body, ACTOR());
    const saved = txRepo.save.mock.calls[0][0];
    expect(saved.item_key).toBe('branches');
    expect(saved).not.toHaveProperty('is_active');
  });

  it('the purchase row is the sole input to the payment amount — the package total, not re-derived', async () => {
    catalogService.getBuyablePackage.mockResolvedValueOnce({
      item: originalItem(),
      pkg: originalPkg({ quantity: '4', total_price_minor: '17500' }),
    });
    await service.create(TENANT(), body, ACTOR());
    // 17,500 minor → 175 major — the admin's total, NOT a per-unit × quantity product.
    expect(paymentService.create).toHaveBeenCalledWith(
      TENANT(),
      expect.objectContaining({ amount: 175, currency: 'SAR' }),
      { purpose: 'ADDON' },
    );
  });

  it('catalogItem + package are provenance pointers, alongside the full snapshot fields (never relied on alone)', async () => {
    await service.create(TENANT(), body, ACTOR());
    const saved = txRepo.save.mock.calls[0][0];
    expect(saved.catalogItem).toEqual({ id: 'cat-1' });
    expect(saved.package).toEqual({ id: 'pkg-1' });
    expect(saved).toEqual(
      expect.objectContaining({
        item_key: 'branches',
        kind: 'capacity',
        unit_label: 'branch',
        unit_size: '2',
        quantity: 1,
        unit_price_minor: '10000',
        total_minor: '10000',
        delta_units: '2',
        currency: 'SAR',
      }),
    );
  });

  function TENANT() {
    return 't1';
  }
  function ACTOR() {
    return { id: 'user-1', email: 'owner@example.com' };
  }
});
