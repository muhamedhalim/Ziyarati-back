import { ConflictException } from '@nestjs/common';
import { of, throwError, lastValueFrom } from 'rxjs';

import { AppError } from '../../../common/errors/app-error';

import { ApiLoggingInterceptor } from './api-logging.interceptor';

/**
 * Phase 2.1 — the sampling/skip policy is now behaviour, so it gets tests.
 *
 * It had none, which is how the skip pattern shipped matching nothing: it was
 * written without the `api/v1` global prefix that `req.path` actually carries,
 * so every health probe and Prometheus scrape wrote an `api_logs` row.
 */
describe('ApiLoggingInterceptor', () => {
  const record = jest.fn().mockResolvedValue(undefined);

  const build = (env: Record<string, string | undefined>, principalId?: string) =>
    new ApiLoggingInterceptor(
      { record } as never,
      {
        getTenantId: () => 'tenant-1',
        getUser: () => (principalId ? { id: principalId } : undefined),
      } as never,
      { get: (k: string) => env[k] } as never,
    );

  const ctx = (path: string, statusCode = 200) =>
    ({
      getType: () => 'http',
      getClass: () => ({ name: 'SomeController' }),
      switchToHttp: () => ({
        getRequest: () => ({ path, method: 'GET', ip: '10.0.0.1', route: { path } }),
        getResponse: () => ({ statusCode }),
      }),
    }) as never;

  const run = async (
    interceptor: ApiLoggingInterceptor,
    path: string,
    statusCode = 200,
  ) => {
    await lastValueFrom(
      interceptor.intercept(ctx(path, statusCode), { handle: () => of('ok') } as never),
    );
  };

  beforeEach(() => record.mockClear());

  describe('skip list', () => {
    // The regression this whole phase started from.
    it.each([
      '/api/v1/system/health/readiness',
      '/api/v1/system/health/liveness',
      '/api/v1/metrics',
      '/api/v1/docs',
      '/api/v1/favicon.ico',
      // Prefix-less form must keep working — the worker root mounts no prefix.
      '/metrics',
      '/system/health',
    ])('never records %s', async (path) => {
      await run(build({}), path);
      expect(record).not.toHaveBeenCalled();
    });

    it('still records a normal application route', async () => {
      await run(build({}), '/api/v1/appointments');
      expect(record).toHaveBeenCalledTimes(1);
    });

    // Guard against a lazier pattern that would match any path CONTAINING the
    // word — `/api/v1/tenants/docs` is a real route, not a docs mount.
    it('does not skip a route that merely contains a skipped word', async () => {
      await run(build({}), '/api/v1/tenants/docs');
      expect(record).toHaveBeenCalledTimes(1);
    });
  });

  describe('sampling policy', () => {
    it('records nothing when disabled', async () => {
      await run(build({ PLATFORM_API_LOG_ENABLED: 'false' }), '/api/v1/appointments');
      expect(record).not.toHaveBeenCalled();
    });

    it('defaults to disabled under NODE_ENV=test so load runs are deterministic', async () => {
      await run(build({ NODE_ENV: 'test' }), '/api/v1/appointments');
      expect(record).not.toHaveBeenCalled();
    });

    it('an explicit opt-in still enables it under NODE_ENV=test', async () => {
      await run(
        build({ NODE_ENV: 'test', PLATFORM_API_LOG_ENABLED: 'true' }),
        '/api/v1/appointments',
      );
      expect(record).toHaveBeenCalledTimes(1);
    });

    it('defaults to a 0.1 sample in production', async () => {
      const spy = jest.spyOn(Math, 'random').mockReturnValue(0.5); // > 0.1 => drop
      await run(build({ NODE_ENV: 'production' }), '/api/v1/appointments');
      expect(record).not.toHaveBeenCalled();
      spy.mockReturnValue(0.05); // < 0.1 => keep
      await run(build({ NODE_ENV: 'production' }), '/api/v1/appointments');
      expect(record).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });

    it('does not sample at all when sample >= 1 (no Math.random call)', async () => {
      const spy = jest.spyOn(Math, 'random');
      await run(build({ PLATFORM_API_LOG_SAMPLE: '1' }), '/api/v1/appointments');
      expect(record).toHaveBeenCalledTimes(1);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    // The two carve-outs: sampling must never hide an error or corrupt
    // per-API-key usage metering, which is what api_logs exists for.
    it('ALWAYS records a >=400 response even at sample 0', async () => {
      await run(build({ PLATFORM_API_LOG_SAMPLE: '0' }), '/api/v1/appointments', 403);
      expect(record).toHaveBeenCalledTimes(1);
    });

    it('ALWAYS records an API-key request even at sample 0', async () => {
      await run(
        build({ PLATFORM_API_LOG_SAMPLE: '0' }, 'apikey:key-123'),
        '/api/v1/integration/appointments',
      );
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0][1]).toMatchObject({ apiKeyId: 'key-123' });
    });

    it('drops ordinary sampled-out traffic at sample 0', async () => {
      await run(build({ PLATFORM_API_LOG_SAMPLE: '0' }), '/api/v1/appointments', 200);
      expect(record).not.toHaveBeenCalled();
    });
  });

  // P2-6: an error burst (scanner, retry loop) must not become the busiest write in the database.
  describe('error-burst cap', () => {
    const cfg = { PLATFORM_API_LOG_SAMPLE: '0', PLATFORM_API_LOG_ERROR_PER_MIN: '3' };
    afterEach(() => jest.restoreAllMocks());

    it('stores errors up to the per-minute cap, then counts instead of storing', async () => {
      const i = build(cfg);
      for (let n = 0; n < 10; n++) await run(i, '/api/v1/appointments', 404);
      expect(record).toHaveBeenCalledTimes(3);
    });

    it('starts a fresh allowance every minute and reports how many were not stored', async () => {
      let now = 5_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      const i = build(cfg);
      const warn = jest
        .spyOn((i as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn')
        .mockImplementation(() => undefined);
      for (let n = 0; n < 5; n++) await run(i, '/api/v1/appointments', 500);
      expect(record).toHaveBeenCalledTimes(3);
      now += 60_000;
      await run(i, '/api/v1/appointments', 500);
      expect(record).toHaveBeenCalledTimes(4);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('2 error row(s) not stored'));
    });

    it('never throttles API-key traffic, even when it errors (per-key metering must stay exact)', async () => {
      const i = build(cfg, 'apikey:key-123');
      for (let n = 0; n < 6; n++) await run(i, '/api/v1/integration/appointments', 429);
      expect(record).toHaveBeenCalledTimes(6);
    });

    it('does not apply outside production-style sampling (sample 1 records everything)', async () => {
      const i = build({ PLATFORM_API_LOG_SAMPLE: '1', PLATFORM_API_LOG_ERROR_PER_MIN: '1' });
      for (let n = 0; n < 4; n++) await run(i, '/api/v1/appointments', 404);
      expect(record).toHaveBeenCalledTimes(4);
    });
  });

  // BUG-01: domain refusals (AppError carries `statusCode`, not `status`) were all logged as 500.
  it.each([
    ['HttpException', () => new ConflictException(), 409],
    ['AppError not found', () => AppError.notFound(), 404],
    ['AppError forbidden', () => AppError.forbidden(), 403],
    ['unknown error', () => new Error('boom'), 500],
  ])('records the status the client receives when the handler throws %s', async (_n, make, expected) => {
    const interceptor = build({});
    await expect(
      lastValueFrom(
        interceptor.intercept(ctx('/api/v1/appointments'), {
          handle: () => throwError(make),
        } as never),
      ),
    ).rejects.toBeDefined();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][1]).toMatchObject({ statusCode: expected });
  });

  it('never lets a logging failure escape into the request', async () => {
    record.mockRejectedValueOnce(new Error('db down'));
    await expect(run(build({}), '/api/v1/appointments')).resolves.toBeUndefined();
  });
});
