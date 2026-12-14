import { typeOrmFactory, MetricsAwareTypeOrmLogger } from './typeorm.config';
import { createMockConfigService } from '../../test/utils/mock-factories';
import { MetricsService } from '../metrics/metrics.service';
import { TenantContextService } from '../core/tenant-context/tenant-context.service';

jest.mock('./run-migrations-with-lock', () => ({
  // Keep the real pure helpers (migrationsOnBoot); only the DB-touching runner is faked.
  ...jest.requireActual('./run-migrations-with-lock'),
  runMigrationsWithAdvisoryLock: jest.fn().mockResolvedValue(undefined),
}));

import { runMigrationsWithAdvisoryLock } from './run-migrations-with-lock';

describe('typeOrmFactory', () => {
  const baseEnv = {
    DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
    NODE_ENV: 'development',
  };

  describe('MIGRATIONS_ON_BOOT (P3-03)', () => {
    beforeEach(() => (runMigrationsWithAdvisoryLock as jest.Mock).mockClear());

    it('runs migrations at boot by default - behaviour unchanged', async () => {
      await typeOrmFactory(createMockConfigService(baseEnv) as any);
      expect(runMigrationsWithAdvisoryLock).toHaveBeenCalledTimes(1);
    });

    it('MIGRATIONS_ON_BOOT=false skips the boot run (the deploy migrate task owns schema changes)', async () => {
      await typeOrmFactory(
        createMockConfigService({ ...baseEnv, MIGRATIONS_ON_BOOT: 'false' }) as any,
      );
      expect(runMigrationsWithAdvisoryLock).not.toHaveBeenCalled();
    });

    it('any other value keeps migrations on - only the exact word "false" turns them off', async () => {
      await typeOrmFactory(
        createMockConfigService({ ...baseEnv, MIGRATIONS_ON_BOOT: 'no' }) as any,
      );
      expect(runMigrationsWithAdvisoryLock).toHaveBeenCalledTimes(1);
    });
  });

  // FND-047: node-postgres's own default `connectionTimeoutMillis` is 0 (wait
  // forever). Without an explicit bound here, ANY pool-oversubscription path —
  // this one or a future one — hangs indefinitely instead of failing clearly.
  // This is defense-in-depth alongside the real fix (UsageService's manager
  // threading) — see access-control/billing-mode/free-access-override specs.
  it('sets a finite, positive connectionTimeoutMillis by default', async () => {
    const config = createMockConfigService(baseEnv);
    const options = await typeOrmFactory(config as any);
    const extra = (options as { extra: Record<string, unknown> }).extra;
    expect(extra.connectionTimeoutMillis).toBeGreaterThan(0);
    expect(Number.isFinite(extra.connectionTimeoutMillis)).toBe(true);
  });

  it('honors DB_POOL_CONNECTION_TIMEOUT when set', async () => {
    const config = createMockConfigService({
      ...baseEnv,
      DB_POOL_CONNECTION_TIMEOUT: 5000,
    });
    const options = await typeOrmFactory(config as any);
    const extra = (options as { extra: Record<string, unknown> }).extra;
    expect(extra.connectionTimeoutMillis).toBe(5000);
  });

  it('never increases the pool max as part of this timeout addition (FND-047 — not the primary fix)', async () => {
    const config = createMockConfigService(baseEnv);
    const options = await typeOrmFactory(config as any);
    const extra = (options as { extra: Record<string, unknown> }).extra;
    expect(extra.max).toBe(15); // unchanged existing default
  });

  // P0-3 (infrastructure readiness review 2026-12-14): statement_timeout is enforced by the
  // SERVER, so it cannot fire when the server is gone (RDS host / AZ loss, a failover that
  // never resets the socket). These client-side bounds stop a request from hanging on a dead
  // TCP connection.
  describe('client-side bounds for a database that has gone away (P0-3)', () => {
    const extraOf = async (
      env: Record<string, unknown>,
      role: 'api' | 'worker' = 'api',
    ): Promise<Record<string, unknown>> =>
      (
        (await typeOrmFactory(
          createMockConfigService({ ...baseEnv, ...env }) as any,
          role,
        )) as { extra: Record<string, unknown> }
      ).extra;

    it('turns TCP keepalive on with a 10 s idle delay by default', async () => {
      const extra = await extraOf({});
      expect(extra.keepAlive).toBe(true);
      expect(extra.keepAliveInitialDelayMillis).toBe(10_000);
    });

    it('sets query_timeout 5 s above the role statement_timeout, so the server-side cancel fires first', async () => {
      const api = await extraOf({}, 'api');
      const worker = await extraOf({}, 'worker');
      expect(api.statement_timeout).toBe(30_000);
      expect(api.query_timeout).toBe(35_000);
      expect(worker.statement_timeout).toBe(120_000);
      expect(worker.query_timeout).toBe(125_000);
    });

    it('follows an overridden statement_timeout, and is off when statement_timeout is off (0)', async () => {
      expect((await extraOf({ API_DB_STATEMENT_TIMEOUT: 20_000 })).query_timeout).toBe(25_000);
      expect((await extraOf({ DB_STATEMENT_TIMEOUT: 0 })).query_timeout).toBe(0);
    });

    it('honours explicit query timeout overrides, role-specific first', async () => {
      expect((await extraOf({ DB_QUERY_TIMEOUT: 40_000 })).query_timeout).toBe(40_000);
      expect(
        (await extraOf({ DB_QUERY_TIMEOUT: 40_000, WORKER_DB_QUERY_TIMEOUT: 200_000 }, 'worker'))
          .query_timeout,
      ).toBe(200_000);
    });

    it('accepts the keepalive delay as an environment string and ignores an unusable value', async () => {
      expect((await extraOf({ DB_KEEPALIVE_INITIAL_DELAY: '5000' })).keepAliveInitialDelayMillis).toBe(5_000);
      expect((await extraOf({ DB_KEEPALIVE_INITIAL_DELAY: 'soon' })).keepAliveInitialDelayMillis).toBe(10_000);
      expect((await extraOf({ DB_KEEPALIVE_INITIAL_DELAY: -1 })).keepAliveInitialDelayMillis).toBe(10_000);
    });
  });

  // ── 015-db-api-efficiency-audit — P10/T062/T063 (spec §21.2 gap) ──────────

  it('wires a MetricsAwareTypeOrmLogger (not the plain `logging` array) when a MetricsService is supplied', async () => {
    const config = createMockConfigService(baseEnv);
    const metrics = new MetricsService();
    const options = await typeOrmFactory(config as any, 'api', metrics);
    expect((options as { logger?: unknown }).logger).toBeInstanceOf(
      MetricsAwareTypeOrmLogger,
    );
    // TypeORM ignores `logging` once a custom `logger` object is supplied
    // (LoggerFactory.create) — asserting it is unset here documents that,
    // rather than leaving a dead option that looks load-bearing.
    expect((options as { logging?: unknown }).logging).toBeUndefined();
  });

  it('still wires the safe logger (no counter) when no MetricsService is supplied — never TypeORM\'s parameter-printing default (LSA-01)', async () => {
    const config = createMockConfigService(baseEnv);
    const options = await typeOrmFactory(config as any);
    expect((options as { logger?: unknown }).logger).toBeInstanceOf(
      MetricsAwareTypeOrmLogger,
    );
    expect((options as { logging?: unknown }).logging).toBeUndefined();
  });
});

describe('MetricsAwareTypeOrmLogger (T062/T063)', () => {
  function build() {
    const metrics = new MetricsService();
    const tenantContext = new TenantContextService();
    const logger = new MetricsAwareTypeOrmLogger(metrics, [
      'query',
      'error',
      'warn',
    ]);
    return { metrics, tenantContext, logger };
  }

  it('increments db_queries_total once per logQuery call', async () => {
    const { metrics, tenantContext, logger } = build();
    await tenantContext.run(async () => {
      tenantContext.setRoute('/appointments/:id');
      logger.logQuery('SELECT 1', []);
      logger.logQuery('SELECT 2', []);
    });
    const body = await metrics.render();
    const lines = body
      .split('\n')
      .filter((l) => l.startsWith('db_queries_total{'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('route="/appointments/:id"');
    expect(lines[0].trim().endsWith(' 2')).toBe(true);
  });

  it('labels queries fired outside any request context as route="unknown", never crashing', async () => {
    const { metrics, logger } = build();
    logger.logQuery('SELECT 1', []);
    const body = await metrics.render();
    expect(body).toContain('route="unknown"');
  });

  it('gives two different routes two different series', async () => {
    const { metrics, tenantContext, logger } = build();
    await tenantContext.run(async () => {
      tenantContext.setRoute('/appointments/:id');
      logger.logQuery('SELECT 1', []);
    });
    await tenantContext.run(async () => {
      tenantContext.setRoute('/crm/customers');
      logger.logQuery('SELECT 2', []);
    });
    const body = await metrics.render();
    expect(body).toContain('route="/appointments/:id"');
    expect(body).toContain('route="/crm/customers"');
  });

  it('NEVER passes query text or parameters to MetricsService — counter only', async () => {
    const metrics = new MetricsService();
    const recordSpy = jest.spyOn(metrics, 'recordDbQuery');
    const tenantContext = new TenantContextService();
    const logger = new MetricsAwareTypeOrmLogger(metrics, [
      'query',
      'error',
      'warn',
    ]);
    await tenantContext.run(async () => {
      tenantContext.setRoute('/crm/customers');
      logger.logQuery(`SELECT * FROM customers WHERE email = $1`, [
        'secret-patient@example.com',
      ]);
    });
    expect(recordSpy).toHaveBeenCalledTimes(1);
    // The ONLY argument ever passed is the route string — never the query,
    // never the parameters array, never anything derived from them.
    expect(recordSpy).toHaveBeenCalledWith('/crm/customers');
  });

  it('never puts a tenant id in the label — recordDbQuery only ever accepts a route string', () => {
    // Structural guard, not a runtime one: `MetricsService.recordDbQuery`'s
    // signature is `(route: string) => void` — there is no parameter shape
    // through which a tenant id could reach a label even by mistake.
    const metrics = new MetricsService();
    expect(metrics.recordDbQuery.length).toBe(1);
  });

  it('still writes query text to the console delegate when logging is enabled (behavior preserved)', () => {
    const metrics = new MetricsService();
    const logger = new MetricsAwareTypeOrmLogger(metrics, [
      'query',
      'error',
      'warn',
    ]);
    const delegate = (
      logger as unknown as { delegate: { logQuery: jest.Mock } }
    ).delegate;
    const spy = jest.spyOn(delegate, 'logQuery');
    logger.logQuery('SELECT 1', []);
    expect(spy).toHaveBeenCalledWith('SELECT 1', [], undefined);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P0.3 — the production synchronize guard, and the migrated-database guard.
//
// P0.2 SCHEMA-008 recorded that this file's single most important safety
// property — "production refuses to boot with synchronize on" — was verified
// by hand and pinned by NOTHING. These are the tests that pin it.
//
// P0.2 measured, on a disposable database, what one synchronize boot does to a
// fully-migrated schema: 178 DROP INDEX, 120 DROP CONSTRAINT, 23 DROP COLUMN,
// 28 DROP NOT NULL — a net loss of 32 integrity guards plus the data in 23
// columns. Everything below exists to keep that unreachable.
// ═══════════════════════════════════════════════════════════════════════════

describe('typeOrmFactory — synchronize is refused in production (P0.3 / SCHEMA-008)', () => {
  // Production also requires a CA (ZT-012), and that gate fires FIRST — so
  // every production case here supplies one. It is a syntactically valid but
  // functionally inert placeholder: `databaseSslOptions` only ever hands the
  // string to Node's TLS layer, and no connection is opened in these tests.
  const prodEnv = {
    DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
    NODE_ENV: 'production',
    DB_SSL_CA_CERT:
      '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
  };

  it('THROWS for the API role when NODE_ENV=production and TYPEORM_SYNCHRONIZE=true', async () => {
    const config = createMockConfigService({
      ...prodEnv,
      TYPEORM_SYNCHRONIZE: 'true',
    });
    await expect(typeOrmFactory(config as any, 'api')).rejects.toThrow(
      /synchronize is NOT allowed in production/,
    );
  });

  it('THROWS identically for the WORKER role — both process roots share one guard', async () => {
    const config = createMockConfigService({
      ...prodEnv,
      TYPEORM_SYNCHRONIZE: 'true',
    });
    await expect(typeOrmFactory(config as any, 'worker')).rejects.toThrow(
      /synchronize is NOT allowed in production/,
    );
  });

  it('boots in production with synchronize=false, and never enables the synchronizer', async () => {
    const config = createMockConfigService({
      ...prodEnv,
      TYPEORM_SYNCHRONIZE: 'false',
    });
    const options = await typeOrmFactory(config as any);
    expect((options as { synchronize: boolean }).synchronize).toBe(false);
    // `migrationsRun: false` is correct and NOT a defect: migrations are run
    // explicitly by `runMigrationsWithAdvisoryLock` before this DataSource is
    // constructed, behind a Postgres advisory lock (see the factory's own
    // docstring). TypeORM's runner is deliberately unused.
    expect((options as { migrationsRun: boolean }).migrationsRun).toBe(false);
  });

  it('treats an UNSET TYPEORM_SYNCHRONIZE as off in production', async () => {
    const config = createMockConfigService(prodEnv);
    const options = await typeOrmFactory(config as any);
    expect((options as { synchronize: boolean }).synchronize).toBe(false);
  });

  it('fails CLOSED on truthy-looking non-"true" values — the comparison is exact', async () => {
    for (const value of ['TRUE', 'True', '1', 'yes', 'on']) {
      const config = createMockConfigService({
        ...prodEnv,
        TYPEORM_SYNCHRONIZE: value,
      });
      const options = await typeOrmFactory(config as any);
      expect((options as { synchronize: boolean }).synchronize).toBe(false);
    }
  });

  it('refuses synchronize for an UNRECOGNISED NODE_ENV too (P0.3 SCHEMA-007 — fail closed)', async () => {
    // `PRODUCTION`, `prod` and `production ` used to take the development
    // branch: synchronize enabled, TLS verification off. An unknown value is
    // now treated as production.
    for (const nodeEnv of ['PRODUCTION', 'prod', 'production ', 'staging']) {
      const config = createMockConfigService({
        ...prodEnv,
        NODE_ENV: nodeEnv,
        TYPEORM_SYNCHRONIZE: 'true',
      });
      await expect(typeOrmFactory(config as any)).rejects.toThrow(
        /synchronize is NOT allowed in production/,
      );
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P0.6 / SCHEMA-011 — the migrated-database waiver is scoped to one database
// on one machine, not a bare boolean.
//
// Every case below reaches `assertSynchronizeIsSafeForTarget` with
// TYPEORM_SYNCHRONIZE=true against a NON-production NODE_ENV — the
// production guard (tested above) already refuses synchronize before this
// function is ever reached, so it is not re-proven here. Every REJECTED case
// short-circuits before any DB connection is attempted (a name/host mismatch
// is caught from the URL string alone), so no live Postgres is needed for
// them. The ACCEPTED case also never reaches the DB — a valid waiver returns
// before the migrated-database probe — so it needs no live Postgres either;
// what happens when there is genuinely NO waiver against a real migrated or
// virgin database is covered by `test/integration/synchronize-guard.int-spec.ts`.
// ═══════════════════════════════════════════════════════════════════════════

describe('typeOrmFactory — the synchronize-migrated-DB waiver is scoped (P0.6)', () => {
  const devEnv = { NODE_ENV: 'development', TYPEORM_SYNCHRONIZE: 'true' };

  it('REJECTS a bare "true" — the old, unscoped contract', async () => {
    const config = createMockConfigService({
      ...devEnv,
      DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/mydb',
      TYPEORM_SYNCHRONIZE_ALLOW_MIGRATED_DB: 'true',
    });
    await expect(typeOrmFactory(config as any)).rejects.toThrow(
      /is no longer accepted/,
    );
  });

  it('REJECTS a waiver naming a DIFFERENT database than DATABASE_URL', async () => {
    const config = createMockConfigService({
      ...devEnv,
      DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/mydb',
      TYPEORM_SYNCHRONIZE_ALLOW_MIGRATED_DB: 'someone_elses_db',
    });
    await expect(typeOrmFactory(config as any)).rejects.toThrow(
      /but DATABASE_URL names database "mydb"/,
    );
  });

  it('REJECTS a matching database name on a NON-loopback host', async () => {
    const config = createMockConfigService({
      ...devEnv,
      DATABASE_URL: 'postgres://user:pass@staging.internal:5432/mydb',
      TYPEORM_SYNCHRONIZE_ALLOW_MIGRATED_DB: 'mydb',
    });
    await expect(typeOrmFactory(config as any)).rejects.toThrow(
      /its host is "staging\.internal", not loopback/,
    );
  });

  it('REJECTS a matching database name on a Docker Compose service-name host', async () => {
    // The exact shape docker-compose.prod.yml uses for its `postgres` service
    // — refused here even though that stack is additionally blocked by
    // NODE_ENV=production, because the waiver itself must never trust it.
    const config = createMockConfigService({
      ...devEnv,
      DATABASE_URL: 'postgres://user:pass@postgres:5432/mydb',
      TYPEORM_SYNCHRONIZE_ALLOW_MIGRATED_DB: 'mydb',
    });
    await expect(typeOrmFactory(config as any)).rejects.toThrow(
      /its host is "postgres", not loopback/,
    );
  });

  // The URL's own syntax, not the bare `hostname` `URL` reports back — an
  // IPv6 loopback MUST be bracketed in the URL itself (RFC 3986); `new
  // URL(...).hostname` then reports it back unbracketed (`::1`), which is
  // the form `LOOPBACK_HOSTS` actually needs to contain.
  it.each([
    ['localhost', 'postgres://user:pass@localhost:5432/mydb'],
    ['127.0.0.1', 'postgres://user:pass@127.0.0.1:5432/mydb'],
    ['[::1]', 'postgres://user:pass@[::1]:5432/mydb'],
  ])(
    'ACCEPTS a matching database name on loopback host %s',
    async (_label, databaseUrl) => {
      const config = createMockConfigService({
        ...devEnv,
        DATABASE_URL: databaseUrl,
        TYPEORM_SYNCHRONIZE_ALLOW_MIGRATED_DB: 'mydb',
      });
      const options = await typeOrmFactory(config as any);
      expect((options as { synchronize: boolean }).synchronize).toBe(true);
    },
  );

  it('treats "false" (the Joi default) as no waiver, not a database named "false"', async () => {
    // Reaches the real migrated-DB probe against an unreachable host, which
    // FAILS OPEN (by design — see the function's own docstring) rather than
    // throwing, so this still resolves without a live Postgres.
    const config = createMockConfigService({
      ...devEnv,
      DATABASE_URL: 'postgres://user:pass@127.0.0.1:59999/mydb',
      TYPEORM_SYNCHRONIZE_ALLOW_MIGRATED_DB: 'false',
    });
    const options = await typeOrmFactory(config as any);
    expect((options as { synchronize: boolean }).synchronize).toBe(true);
  });
});
