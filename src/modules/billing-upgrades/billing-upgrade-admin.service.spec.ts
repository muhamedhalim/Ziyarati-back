import { BillingUpgradeAdminService } from './billing-upgrade-admin.service';
import { BillingUpgradeRequest } from '../../entities/BillingUpgrades/BillingUpgradeRequest';
import { ResourcePriceCatalog } from '../../entities/ResourcePricing/ResourcePriceCatalog';
import { ErrorCode } from '../../common/errors';
import { BILLING_UPGRADE_STATUS, BILLING_UPGRADE_TYPE } from './billing-upgrade.constants';
import {
  createMockDataSource,
  createMockEntityManager,
  createMockRepository,
  MockDataSource,
  MockRepository,
} from '../../../test/utils/mock-factories';

describe('BillingUpgradeAdminService', () => {
  let service: BillingUpgradeAdminService;
  let requests: MockRepository;
  let dataSource: MockDataSource;
  let usage: { getHistoricalAverage: jest.Mock };
  let aiEstimate: { estimate: jest.Mock };
  let history: { record: jest.Mock; listAll: jest.Mock };
  const repoMap = new Map();
  const actor = { id: 'admin-1', email: 'admin@platform.test' };

  beforeEach(() => {
    requests = createMockRepository();
    repoMap.set(BillingUpgradeRequest, requests);
    dataSource = createMockDataSource(createMockEntityManager(repoMap));
    usage = { getHistoricalAverage: jest.fn().mockResolvedValue(null) };
    aiEstimate = { estimate: jest.fn() };
    history = { record: jest.fn(), listAll: jest.fn().mockResolvedValue([]) };

    service = new BillingUpgradeAdminService(
      requests as any,
      dataSource as any,
      usage as any,
      aiEstimate as any,
      history as any,
    );
  });

  afterEach(() => jest.clearAllMocks());

  const futureIso = () => new Date(Date.now() + 7 * 86_400_000).toISOString();

  describe('quote', () => {
    let catalog: MockRepository;

    beforeEach(() => {
      catalog = createMockRepository();
      dataSource.manager.getRepository = jest.fn((entity: unknown) =>
        entity === ResourcePriceCatalog ? catalog : requests,
      ) as any;
    });

    /** An active, priced AI_TOKENS catalog row — 10.00 SAR (1000 minor units) per 1,000 tokens. */
    const aiTokensCatalogItem = (overrides: Partial<ResourcePriceCatalog> = {}) => ({
      item_key: 'AI_TOKENS',
      kind: 'credit',
      unit_label: 'tokens_1k',
      unit_size: '1000',
      unit_price_minor: '1000',
      currency: 'SAR',
      min_quantity: 1,
      max_quantity: 20,
      is_active: true,
      sort_order: 0,
      ...overrides,
    });

    it('rejects quoting a request that is not in a quotable status', async () => {
      requests.findOne.mockResolvedValueOnce({ id: 'req-1', status: BILLING_UPGRADE_STATUS.PAYMENT_PROCESSING });
      await expect(
        service.quote('req-1', actor, {
          finalPriceMinor: 10000,
          billingPeriod: 'one_time',
          quoteExpiresAt: futureIso(),
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_REQUEST_STATUS });
    });

    it('rejects an approvedQuantity at or below the current limit (tamper/consistency guard)', async () => {
      requests.findOne.mockResolvedValueOnce({
        id: 'req-1',
        status: BILLING_UPGRADE_STATUS.PENDING_REVIEW,
        type: BILLING_UPGRADE_TYPE.USAGE_LIMIT,
        current_limit: '1000',
      });
      await expect(
        service.quote('req-1', actor, {
          approvedQuantity: 500,
          finalPriceMinor: 10000,
          billingPeriod: 'one_time',
          quoteExpiresAt: futureIso(),
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    });

    it('rejects a quote expiry that is not in the future', async () => {
      await expect(
        service.quote('req-1', actor, {
          finalPriceMinor: 10000,
          billingPeriod: 'one_time',
          quoteExpiresAt: new Date(Date.now() - 1000).toISOString(),
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    });

    it('quotes successfully even when no AI estimate was ever generated (never blocks manual pricing)', async () => {
      requests.findOne.mockResolvedValueOnce({
        id: 'req-1',
        status: BILLING_UPGRADE_STATUS.PENDING_REVIEW,
        type: BILLING_UPGRADE_TYPE.FEATURE,
        ai_estimated_provider_cost_minor: undefined,
        ai_recommended_price_minor: undefined,
      });
      requests.save.mockImplementationOnce(async (r: any) => r);

      const result = await service.quote('req-1', actor, {
        finalPriceMinor: 25000,
        billingPeriod: 'monthly',
        quoteExpiresAt: futureIso(),
        notes: 'Manual price — AI estimate unavailable',
      } as any);

      expect(result.status).toBe(BILLING_UPGRADE_STATUS.AWAITING_OWNER_APPROVAL);
      expect(result.final_price_minor).toBe('25000');
    });

    describe('usage_limit requests — quantity + TOTAL price set directly by the admin (2026-11-18)', () => {
      const usageRequest = (overrides: Record<string, unknown> = {}) => ({
        id: 'req-1',
        status: BILLING_UPGRADE_STATUS.PENDING_REVIEW,
        type: BILLING_UPGRADE_TYPE.USAGE_LIMIT,
        usage_metric: 'APPOINTMENTS',
        current_limit: '500',
        ...overrides,
      });

      it.each([
        ['APPOINTMENTS', 1500, 500_000],
        ['AI_TOKENS', 50_000, 30_000],
        ['CAMPAIGNS', 600, 150_000],
      ])('%s: stores approvedQuantity=%i and the admin total %i unchanged — no unit price applied', async (metric, qty, total) => {
        requests.findOne.mockResolvedValueOnce(usageRequest({ usage_metric: metric }));
        catalog.findOne.mockResolvedValue(aiTokensCatalogItem()); // a priced catalog row must NOT override
        requests.save.mockImplementationOnce(async (r: any) => r);

        const result = await service.quote('req-1', actor, {
          approvedQuantity: qty,
          finalPriceMinor: total,
          billingPeriod: 'one_time',
          quoteExpiresAt: futureIso(),
        } as any);

        expect(result.approved_quantity).toBe(String(qty));
        expect(result.final_price_minor).toBe(String(total));
        expect(catalog.findOne).not.toHaveBeenCalled();
      });

      it('accepts a non-proportional price for a delta that is not a catalog multiple', async () => {
        requests.findOne.mockResolvedValueOnce(usageRequest({ usage_metric: 'AI_TOKENS', current_limit: '0' }));
        requests.save.mockImplementationOnce(async (r: any) => r);

        const result = await service.quote('req-1', actor, {
          approvedQuantity: 1500,
          finalPriceMinor: 7777,
          billingPeriod: 'one_time',
          quoteExpiresAt: futureIso(),
        } as any);

        expect(result.final_price_minor).toBe('7777');
      });

      it('works when the current limit is unbounded (null)', async () => {
        requests.findOne.mockResolvedValueOnce(usageRequest({ current_limit: undefined }));
        requests.save.mockImplementationOnce(async (r: any) => r);

        const result = await service.quote('req-1', actor, {
          approvedQuantity: 5000,
          finalPriceMinor: 12345,
          billingPeriod: 'one_time',
          quoteExpiresAt: futureIso(),
        } as any);

        expect(result.final_price_minor).toBe('12345');
      });

      it.each([
        BILLING_UPGRADE_STATUS.PAYMENT_PROCESSING,
        BILLING_UPGRADE_STATUS.COMPLETED,
        BILLING_UPGRADE_STATUS.REJECTED,
        BILLING_UPGRADE_STATUS.CANCELLED,
      ])('never re-prices a %s request (historical price stays fixed)', async (status) => {
        requests.findOne.mockResolvedValueOnce(usageRequest({ status, final_price_minor: '1000' }));

        await expect(
          service.quote('req-1', actor, {
            approvedQuantity: 9000,
            finalPriceMinor: 1,
            billingPeriod: 'one_time',
            quoteExpiresAt: futureIso(),
          } as any),
        ).rejects.toMatchObject({ code: 'INVALID_REQUEST_STATUS' });
        expect(requests.save).not.toHaveBeenCalled();
      });
    });
  });

  describe('reject', () => {
    it('rejects a request from pending_review', async () => {
      dataSource.manager.getRepository = jest.fn(() => requests) as any;
      requests.findOne.mockResolvedValueOnce({ id: 'req-1', status: BILLING_UPGRADE_STATUS.PENDING_REVIEW });
      requests.save.mockImplementationOnce(async (r: any) => r);
      const result = await service.reject('req-1', actor, { reason: 'Not a good fit right now' });
      expect(result.status).toBe(BILLING_UPGRADE_STATUS.REJECTED);
    });

    it('cannot reject an already-completed request', async () => {
      dataSource.manager.getRepository = jest.fn(() => requests) as any;
      requests.findOne.mockResolvedValueOnce({ id: 'req-1', status: BILLING_UPGRADE_STATUS.COMPLETED });
      await expect(service.reject('req-1', actor, { reason: 'too late' })).rejects.toMatchObject({
        code: ErrorCode.INVALID_REQUEST_STATUS,
      });
    });
  });

  describe('generateEstimate', () => {
    it('stores a heuristic-fallback estimate without throwing when the AI provider fails', async () => {
      requests.findOne.mockResolvedValueOnce({
        id: 'req-1',
        status: BILLING_UPGRADE_STATUS.PENDING_REVIEW,
        type: BILLING_UPGRADE_TYPE.FEATURE,
        feature_key: 'ai_agent',
        tenant: { id: 't1' },
        currency: 'SAR',
      });
      aiEstimate.estimate.mockResolvedValueOnce({
        estimatedProviderCostMinor: 0,
        estimatedInfraCostMinor: 0,
        recommendedPriceMinor: 0,
        confidenceScore: 0,
        assumptions: ['fallback'],
        pricingBreakdown: {},
        source: 'heuristic_fallback',
        error: 'AI provider failed',
      });
      requests.save.mockImplementationOnce(async (r: any) => r);

      const result = await service.generateEstimate('req-1', actor);

      expect(result.ai_estimate_error).toBe('AI provider failed');
      expect(history.record).toHaveBeenCalled();
    });
  });
});
