import { ConfigService } from '@nestjs/config';
import IORedis from 'ioredis';

import { infraUnavailable } from '../../../test/utils/require-infra';
import { AnalyticsCacheService, CACHE_NS } from './analytics-cache.service';

/**
 * Spec 018 / T016 against a REAL Redis (the disposable e2e container on :63790,
 * or REDIS_TEST_URL): write → bust → the next read misses and recomputes.
 * Isolated under a unique key prefix. Skipped — and reported as skipped — when
 * no Redis answers.
 */
const REDIS_URL = process.env.REDIS_TEST_URL ?? 'redis://127.0.0.1:63790';

async function redisAvailable(): Promise<boolean> {
  const probe = new IORedis(REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    connectTimeout: 1000,
    retryStrategy: () => null,
  });
  try {
    await probe.connect();
    return (await probe.ping()) === 'PONG';
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
}

describe('finance cache bust (real Redis)', () => {
  let available = false;
  let service: AnalyticsCacheService;
  const previousPrefix = process.env.QUEUE_ENV_PREFIX;

  beforeAll(async () => {
    available = await redisAvailable();
    if (!available) {
      infraUnavailable('Redis', REDIS_URL);
      return;
    }
    process.env.QUEUE_ENV_PREFIX = `fincache${process.pid}x${Date.now().toString(36)}`;
    const values: Record<string, string> = { REDIS_URL };
    service = new AnalyticsCacheService({
      get: (key: string, def?: unknown) => values[key] ?? def,
    } as unknown as ConfigService);
    await new Promise((r) => setTimeout(r, 200)); // let the lazy connect finish
  });

  afterAll(async () => {
    if (service) await service.onModuleDestroy();
    if (previousPrefix === undefined) delete process.env.QUEUE_ENV_PREFIX;
    else process.env.QUEUE_ENV_PREFIX = previousPrefix;
  });

  const guard = (name: string, fn: () => Promise<void>) =>
    it(name, async () => {
      if (!available) return;
      await fn();
    });

  guard(
    'write → bust → the next read misses and recomputes; other tenants are untouched',
    async () => {
      const first = jest.fn().mockResolvedValue({ netSales: 100 });
      expect(
        await service.wrap('tenant-a', CACHE_NS.FINANCE, 'summary', first),
      ).toEqual({ netSales: 100 });
      expect(first).toHaveBeenCalledTimes(1);

      // warm: served from the cache, producer not called
      const warm = jest.fn().mockResolvedValue({ netSales: 999 });
      expect(
        await service.wrap('tenant-a', CACHE_NS.FINANCE, 'summary', warm),
      ).toEqual({ netSales: 100 });
      expect(warm).not.toHaveBeenCalled();

      await service.wrap('tenant-b', CACHE_NS.FINANCE, 'summary', async () => ({
        netSales: 5,
      }));

      await service.bustFinance('tenant-a');

      const after = jest.fn().mockResolvedValue({ netSales: 150 });
      expect(
        await service.wrap('tenant-a', CACHE_NS.FINANCE, 'summary', after),
      ).toEqual({ netSales: 150 });
      expect(after).toHaveBeenCalledTimes(1);

      const other = jest.fn().mockResolvedValue({ netSales: -1 });
      expect(
        await service.wrap('tenant-b', CACHE_NS.FINANCE, 'summary', other),
      ).toEqual({ netSales: 5 });
      expect(other).not.toHaveBeenCalled();
    },
  );
});
