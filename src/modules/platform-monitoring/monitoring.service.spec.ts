/**
 * T054 (015-db-api-efficiency-audit, P8) — proves `overview()`'s 10s shared
 * cache (T053, POLL-001/CACHE-008) behaves correctly under all four states a
 * read-through cache can be in: hit, miss, explicit bypass, and Redis down.
 *
 * Pure unit test — no database, no Redis. `AnalyticsCacheService` itself
 * (version-counter keys, single-flight lease, fail-open on any Redis error)
 * is already covered by `analytics-cache.service.spec.ts`; this file only
 * proves `MonitoringService` calls it correctly.
 */
import { MonitoringService } from './monitoring.service';

function build(
  options: {
    cached?: unknown;
    failOpen?: boolean;
    env?: Record<string, string>;
    queueCounts?: Record<string, Record<string, number>>;
    failedSince?: Record<string, number> | Error;
    outbox?: { failed: number; pending: number; oldest_pending_seconds: number | null } | Error;
  } = {},
) {
  const dataSource = {
    query: jest.fn().mockImplementation((sql: string) => {
      if (sql.includes('api_logs') && sql.includes('error_rate')) {
        return Promise.resolve([
          { last_hour: 3, today: 10, avg_ms: 42, error_rate: 0 },
        ]);
      }
      if (sql.includes('GROUP BY endpoint')) return Promise.resolve([]);
      if (sql.includes('GROUP BY status')) return Promise.resolve([]);
      if (sql.includes('MAX(created_at)')) {
        return Promise.resolve([
          { last_success: null, last_failure: null, total: 0 },
        ]);
      }
      if (sql.includes('FROM outbox_jobs') && sql.includes('oldest_pending_seconds')) {
        if (options.outbox instanceof Error) return Promise.reject(options.outbox);
        return Promise.resolve([options.outbox ?? { failed: 0, pending: 0, oldest_pending_seconds: null }]);
      }
      if (sql.includes('tenant_verification_documents')) {
        return Promise.resolve([{ docs: 0, bytes: 0 }]);
      }
      return Promise.resolve([]);
    }),
  };

  const queues = {
    queueCounts: jest.fn().mockResolvedValue(options.queueCounts ?? {}),
    failedSinceCounts:
      options.failedSince instanceof Error
        ? jest.fn().mockRejectedValue(options.failedSince)
        : jest.fn().mockResolvedValue(options.failedSince ?? {}),
    redisPing: jest.fn().mockResolvedValue(2),
    kvGet: jest.fn().mockResolvedValue(null),
  };

  const config = {
    get: jest.fn((k: string) => options.env?.[k]),
  };
  const storage = { isConfigured: jest.fn().mockReturnValue(false) };

  const cacheCalls: { ns: string; suffix: string }[] = [];
  const cache = {
    wrap: <T>(
      _scope: string,
      ns: string,
      suffix: string,
      producer: () => Promise<T>,
    ) => {
      cacheCalls.push({ ns, suffix });
      // `failOpen` simulates the REAL AnalyticsCacheService's behavior when
      // Redis is unreachable: `wrap` always falls through to `producer()`,
      // regardless of any value that would otherwise be "cached".
      if (options.failOpen) return producer();
      return 'cached' in options
        ? Promise.resolve(options.cached as T)
        : producer();
    },
  };

  const service = new MonitoringService(
    {} as never, // ApiLog repo — unused directly, only via dataSource.query
    {} as never, // WebhookLog repo — unused directly, only via dataSource.query
    dataSource as never,
    queues as never,
    config as never,
    storage as never,
    cache as never,
  );

  return { service, dataSource, queues, cache, cacheCalls };
}

describe('MonitoringService — overview() caching', () => {
  it('a cache hit runs no aggregation at all', async () => {
    const cached = { system: {}, traffic: {}, collectedAt: 'cached-at' };
    const { service, dataSource, queues } = build({ cached });

    const result = await service.overview();

    expect(result).toEqual(cached);
    expect(dataSource.query).not.toHaveBeenCalled();
    expect(queues.queueCounts).not.toHaveBeenCalled();
  });

  it('a miss reaches the database', async () => {
    const { service, dataSource, queues } = build();

    await service.overview();

    expect(dataSource.query).toHaveBeenCalled();
    expect(queues.queueCounts).toHaveBeenCalledTimes(1);
  });

  it('an explicit `Cache-Control: no-cache` bypasses the cache entirely', async () => {
    const cached = { system: {}, traffic: {}, collectedAt: 'cached-at' };
    const { service, dataSource, cacheCalls } = build({ cached });

    const result = await service.overview({ bypassCache: true });

    expect(cacheCalls).toHaveLength(0);
    expect(dataSource.query).toHaveBeenCalled();
    expect(result.collectedAt).not.toBe('cached-at');
  });

  it('Redis unavailable (fail-open) still reaches the database and returns a correct payload', async () => {
    const { service } = build({ failOpen: true });

    const result = await service.overview();

    expect(result.collectedAt).toEqual(expect.any(String));
    expect(result.system.database).toBeDefined();
    expect(result.traffic.requestsLastHour).toBe(3);
    expect(Array.isArray(result.alerts)).toBe(true);
  });

  it('the cached payload carries no tenant-specific data — it is platform-global', async () => {
    const { service } = build();

    const result = await service.overview();

    // Top-level shape is exactly the platform-wide sections `computeOverview`
    // produces — nothing tenant-scoped ever slips into the one shared entry.
    expect(Object.keys(result).sort()).toEqual(
      [
        'alerts',
        'collectedAt',
        'externalServices',
        'infrastructure',
        'outbox',
        'queues',
        'source',
        'system',
        'traffic',
        'webhooks',
      ].sort(),
    );
    expect(JSON.stringify(result)).not.toMatch(/tenantId/i);
  });

  it('caches under the dedicated PLATFORM namespace with a fixed scope, never a real tenant id', async () => {
    const { service, cacheCalls } = build();

    await service.overview();

    expect(cacheCalls).toEqual([{ ns: 'platform', suffix: 'overview' }]);
  });
});

describe('MonitoringService — AWS-aware provider status and data source', () => {
  const svc = (result: { externalServices: { name: string; status: string }[] }, name: string) =>
    result.externalServices.find((s) => s.name.startsWith(name));

  it('email is judged by the SES region alone — no API key is read', async () => {
    const { service } = build({ env: { AWS_REGION: 'eu-central-1' } });
    const result = await service.overview({ bypassCache: true });
    expect(svc(result, 'Email Provider')).toMatchObject({
      name: 'Email Provider (SES)',
      status: 'configured',
    });
  });

  it('email without an SES region is reported not_configured', async () => {
    const { service } = build();
    const result = await service.overview({ bypassCache: true });
    expect(svc(result, 'Email Provider')?.status).toBe('not_configured');
  });

  it('a leftover RESEND_API_KEY never makes email look configured', async () => {
    const result = await build({ env: { RESEND_API_KEY: 'x' } }).service.overview({
      bypassCache: true,
    });
    expect(svc(result, 'Email Provider')).toMatchObject({
      name: 'Email Provider (SES)',
      status: 'not_configured',
    });
  });

  it('SES_REGION alone is enough (credentials come from the task role)', async () => {
    const result = await build({ env: { SES_REGION: 'eu-central-1' } }).service.overview({
      bypassCache: true,
    });
    expect(svc(result, 'Email Provider')?.status).toBe('configured');
  });

  it('labels object storage as S3, not R2', async () => {
    const result = await build().service.overview({ bypassCache: true });
    expect(svc(result, 'Object Storage')?.name).toBe('Object Storage (S3)');
  });

  it('source exposes the Redis host only — never credentials, port or path', async () => {
    const { service } = build({
      env: {
        NODE_ENV: 'production',
        AWS_REGION: 'eu-central-1',
        REDIS_URL: 'rediss://default:s3cr3t@zt-prod.cache.amazonaws.com:6379/0',
      },
    });
    const { source } = await service.overview({ bypassCache: true });
    expect(source).toMatchObject({
      environment: 'production',
      awsRegion: 'eu-central-1',
      redisHost: 'zt-prod.cache.amazonaws.com',
      failedJobRetentionDays: 7,
    });
    expect(JSON.stringify(source)).not.toMatch(/s3cr3t|6379|default:/);
  });

  it('a malformed REDIS_URL yields a null host instead of throwing', async () => {
    const { service } = build({ env: { REDIS_URL: 'not a url' } });
    const { source } = await service.overview({ bypassCache: true });
    expect(source.redisHost).toBeNull();
  });
});

describe('MonitoringService — recent vs retained failed jobs', () => {
  const counts = (failed: number) => ({
    waiting: 1,
    active: 2,
    delayed: 3,
    completed: 40,
    failed,
  });

  it('reports every BullMQ state per queue exactly as read, plus the 24h failed window', async () => {
    const { service, queues } = build({
      queueCounts: { analytics: counts(7), email: counts(0) },
      failedSince: { analytics: 0, email: 0 },
    });

    const result = await service.overview({ bypassCache: true });

    expect(result.queues).toEqual([
      { name: 'analytics', waiting: 1, active: 2, delayed: 3, completed: 40, failed: 7, failedRecent: 0 },
      { name: 'email', waiting: 1, active: 2, delayed: 3, completed: 40, failed: 0, failedRecent: 0 },
    ]);
    expect(result.system.activeJobs).toBe(4);
    expect(result.system.failedJobs).toBe(7);
    expect(result.system.recentFailedJobs).toBe(0);
    const since = queues.failedSinceCounts.mock.calls[0][0] as number;
    expect(Date.now() - since).toBeGreaterThanOrEqual(24 * 3_600_000);
    expect(Date.now() - since).toBeLessThan(24 * 3_600_000 + 60_000);
  });

  it('retained-only failures stay visible but are labelled as history, not as failing now', async () => {
    const { service } = build({
      queueCounts: { analytics: counts(7) },
      failedSince: { analytics: 0 },
    });

    const result = await service.overview({ bypassCache: true });

    expect(result.alerts).toContainEqual({
      level: 'warning',
      message: '7 failed background job(s) retained from the last 7 days — none in the last 24h',
    });
  });

  it('a failure inside the 24h window is surfaced as a current problem', async () => {
    const { service } = build({
      queueCounts: { analytics: counts(7), email: counts(2) },
      failedSince: { analytics: 1, email: 2 },
    });

    const result = await service.overview({ bypassCache: true });

    expect(result.system.recentFailedJobs).toBe(3);
    expect(result.alerts).toContainEqual({
      level: 'warning',
      message: '3 background job(s) failed in the last 24h (9 retained over 7 days)',
    });
  });

  it('if the recent-window read fails, the window is null (unknown) and the retained count is still alerted', async () => {
    const { service } = build({
      queueCounts: { analytics: counts(7) },
      failedSince: new Error('redis down'),
    });

    const result = await service.overview({ bypassCache: true });

    expect(result.queues[0].failedRecent).toBeNull();
    expect(result.system.recentFailedJobs).toBeNull();
    expect(result.alerts).toContainEqual({
      level: 'warning',
      message: '7 failed background job(s)',
    });
  });

  describe('transactional outbox (CR-09)', () => {
    it('a parked FAILED row is a CRITICAL alert - it is promised work that was never delivered', async () => {
      const { service } = build({ outbox: { failed: 4, pending: 1, oldest_pending_seconds: 3 } });

      const result = await service.overview({ bypassCache: true });

      expect(result.outbox).toEqual({ failed: 4, pending: 1, oldestPendingSeconds: 3 });
      expect(result.alerts).toContainEqual(
        expect.objectContaining({ level: 'critical', message: expect.stringContaining('4 queued job(s) were parked as FAILED') }),
      );
    });

    it('a backlog older than 5 minutes is a warning', async () => {
      const { service } = build({ outbox: { failed: 0, pending: 9, oldest_pending_seconds: 900 } });

      const result = await service.overview({ bypassCache: true });

      expect(result.alerts).toContainEqual(
        expect.objectContaining({ level: 'warning', message: expect.stringContaining('900s') }),
      );
    });

    it('an empty outbox raises nothing', async () => {
      const { service } = build();

      const result = await service.overview({ bypassCache: true });

      expect(result.outbox).toEqual({ failed: 0, pending: 0, oldestPendingSeconds: null });
      expect(result.alerts.some((a) => /parked|queued job/.test(a.message))).toBe(false);
    });

    it('if the outbox read fails it is reported as unknown (null), never as healthy zero', async () => {
      const { service } = build({ outbox: new Error('boom') });

      const result = await service.overview({ bypassCache: true });

      expect(result.outbox).toBeNull();
    });

    it('redriveFailedOutbox returns FAILED rows to PENDING with a fresh budget, bounded, and counts the rows', async () => {
      const { service, dataSource } = build();
      dataSource.query.mockResolvedValueOnce([[{ id: 'a' }, { id: 'b' }], 2]);

      const res = await service.redriveFailedOutbox(10_000_000);

      expect(res).toEqual({ redriven: 2 });
      const [sql, params] = dataSource.query.mock.calls.at(-1)!;
      expect(sql).toContain("SET status = 'PENDING', publish_attempts = 0, next_attempt_at = NULL");
      expect(sql).toContain("WHERE status = 'FAILED'");
      expect(params).toEqual([5000]); // clamped
    });
  });

  it('no failures anywhere → healthy', async () => {
    const { service } = build({
      queueCounts: { analytics: counts(0) },
      failedSince: { analytics: 0 },
    });

    const result = await service.overview({ bypassCache: true });

    expect(result.alerts).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ message: expect.stringContaining('failed background') })]),
    );
  });
});

describe('MonitoringService — whatsappReadiness() Graph API version', () => {
  it('reports the code default when no override is set (source "default")', async () => {
    const { service } = build();
    const r = await service.whatsappReadiness();
    expect(r.graphApiVersionInUse).toBe('v25.0');
    expect(r.graphApiVersionSource).toBe('default');
    expect(r.values.graphApiVersion).toBe('missing');
  });

  it('reports a PINNED override as the version in use (a pinned v21.0 is visible, not just "configured")', async () => {
    const { service } = build({ env: { META_GRAPH_API_VERSION: ' v21.0 ' } });
    const r = await service.whatsappReadiness();
    expect(r.graphApiVersionInUse).toBe('v21.0');
    expect(r.graphApiVersionSource).toBe('env');
    expect(r.values.graphApiVersion).toBe('configured');
  });
});
