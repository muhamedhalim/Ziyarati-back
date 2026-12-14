import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import {
  DataSource,
  type Logger as TypeOrmLogger,
  type QueryRunner,
} from 'typeorm';
import { join } from 'node:path';
import type { TlsOptions } from 'node:tls';

import {
  migrationsOnBoot,
  runMigrationsWithAdvisoryLock,
} from './run-migrations-with-lock';
import { databaseSslOptions, isProductionEnv } from './database-ssl';
import { MetricsService } from '../metrics/metrics.service';
import { getCurrentRequestRoute } from '../core/tenant-context/tenant-context.service';
import {
  SafeTypeOrmLogger,
  type TypeOrmLogging,
} from '../common/logging/typeorm-safe-logger';

/**
 * 015-db-api-efficiency-audit — P10/T062 (spec §21.2 gap). Wraps the
 * value-free `SafeTypeOrmLogger` (LSA-01: failed/slow queries become one
 * structured line with verb, table and SQLSTATE — never SQL parameters) and
 * ALWAYS (query text logging on or off) increments `db_queries_total`,
 * labelled by route. `metrics` is optional: without it only the counter is
 * skipped, never the safe logging.
 *
 * Counter-only, per the Constitution XXVI / spec §21.2 requirement: this
 * class never passes `query`/`parameters` to `MetricsService`, only the fact
 * that one statement executed. `getCurrentRequestRoute()` reads the
 * Express-matched route pattern (never a raw path or tenant id) from the
 * SAME AsyncLocalStorage `TenantContextService` already threads a
 * correlation id through — see that file's `tenantContextAls` docstring for
 * why this reads it via a plain function import rather than DI (a DI edge
 * into `TenantContextService` here would be circular).
 *
 * `TypeOrmModule`'s `logging` option is IGNORED by TypeORM itself once a
 * custom `logger` object (rather than a string preset) is supplied
 * (`LoggerFactory.create` returns a custom-object logger as-is) — so the
 * on/off + level filtering that option used to provide is reproduced here by
 * constructing the delegate with the same `logging` value.
 */
export class MetricsAwareTypeOrmLogger implements TypeOrmLogger {
  /**
   * LSA-01: `SafeTypeOrmLogger`, not TypeORM's `AdvancedConsoleLogger` — the
   * latter prints `query failed: … -- PARAMETERS: [<bound values>]` with
   * plain `console.log`, which put row values on stdout for every failed
   * statement regardless of `TYPEORM_LOGGING`.
   */
  private readonly delegate: SafeTypeOrmLogger;

  constructor(
    private readonly metrics: MetricsService | undefined,
    logging: TypeOrmLogging,
  ) {
    this.delegate = new SafeTypeOrmLogger(logging);
  }

  logQuery(
    query: string,
    parameters?: unknown[],
    queryRunner?: QueryRunner,
  ): void {
    this.metrics?.recordDbQuery(getCurrentRequestRoute() ?? 'unknown');
    this.delegate.logQuery(query, parameters, queryRunner);
  }

  logQueryError(
    error: string | Error,
    query: string,
    parameters?: unknown[],
    queryRunner?: QueryRunner,
  ): void {
    this.delegate.logQueryError(error, query, parameters, queryRunner);
  }

  logQuerySlow(
    time: number,
    query: string,
    parameters?: unknown[],
    queryRunner?: QueryRunner,
  ): void {
    this.delegate.logQuerySlow(time, query, parameters, queryRunner);
  }

  logSchemaBuild(message: string, queryRunner?: QueryRunner): void {
    this.delegate.logSchemaBuild(message, queryRunner);
  }

  logMigration(message: string, queryRunner?: QueryRunner): void {
    this.delegate.logMigration(message, queryRunner);
  }

  log(
    level: 'log' | 'info' | 'warn',
    message: unknown,
    queryRunner?: QueryRunner,
  ): void {
    this.delegate.log(level, message, queryRunner);
  }
}

/**
 * Shared TypeORM configuration factory.
 *
 * Extracted from AppModule so BOTH process roots — the HTTP API (`main.ts`) and
 * the BullMQ worker (`worker.ts`) — use byte-identical database wiring. Behavior
 * is unchanged from the original inline factory; only the entities glob is made
 * relative to this file's new location (`config/` → `../entities`).
 *
 * `poolRole` (gap-closure pass — see docs/CACHING_QUEUES_AUDIT.md §0.8.6)
 * lets the API and worker size their pools independently via
 * `API_DB_POOL_MAX`/`WORKER_DB_POOL_MAX` instead of sharing one `DB_POOL_MAX`
 * name (easy to accidentally apply the same value to both from one shared env
 * template). Each falls back to `DB_POOL_MAX` (default 15) when its
 * role-specific var is unset, so an existing deployment that only sets
 * `DB_POOL_MAX` is completely unaffected.
 */
export async function typeOrmFactory(
  config: ConfigService,
  poolRole: 'api' | 'worker' = 'api',
  metrics?: MetricsService,
): Promise<TypeOrmModuleOptions> {
  const logger = new Logger('TypeORM');

  // P0.3 SCHEMA-007: `isProductionEnv` rather than `=== 'production'`, so an
  // unrecognised NODE_ENV takes the PRODUCTION branch (refusing synchronize,
  // demanding a CA) instead of the permissive one. Unreachable through a normal
  // boot — Joi restricts NODE_ENV to development|production|test and
  // `ConfigService.get` returns the validated value — but this factory is also
  // driven directly by tooling and tests that bypass that validation.
  const isProduction = isProductionEnv(config.get<string>('NODE_ENV'));
  const databaseUrl = config.get<string>('DATABASE_URL');
  if (!databaseUrl) {
    throw new Error('❌ DATABASE_URL is missing in .env');
  }

  // ZT-012: computed ONCE here and reused for both the migration DataSource
  // below and this factory's own runtime DataSource, so the two — which
  // together with data-source.ts are the three sites this finding covers —
  // can never diverge on certificate policy.
  const ssl = databaseSslOptions({
    NODE_ENV: config.get<string>('NODE_ENV'),
    DB_SSL_CA: config.get<string>('DB_SSL_CA'),
    DB_SSL_CA_CERT: config.get<string>('DB_SSL_CA_CERT'),
  });

  const enableSync = config.get<string>('TYPEORM_SYNCHRONIZE') === 'true';
  const synchronize = !isProduction && enableSync;

  // Per-statement SQL logging. Production already refuses to boot with this on
  // (env.validation.ts, AI-011) because it writes parameter values to stdout.
  //
  // Under NODE_ENV=test it is additionally forced OFF unless
  // TYPEORM_LOGGING_IN_TEST is explicitly set. Reason, measured: the tracked
  // `.env` in this repository carries TYPEORM_LOGGING=true, and any test
  // harness that forgot to override it silently measured the logger instead of
  // the application — at 80 it/s that inflated p95 from 58ms to 6,221ms and cut
  // throughput from 168 to 156 req/s. A harness must not have to REMEMBER to
  // turn this off; inheriting it is the failure mode, so test runs opt IN.
  const isTest = config.get<string>('NODE_ENV') === 'test';
  const logging =
    config.get<string>('TYPEORM_LOGGING') === 'true' &&
    (!isTest || config.get<string>('TYPEORM_LOGGING_IN_TEST') === 'true');

  if (isProduction && enableSync) {
    throw new Error('❌ TypeORM synchronize is NOT allowed in production');
  }
  if (synchronize) {
    // P0.3 RULE 3 / RULE 11.7 — the SECOND line of defence, for the case the
    // `NODE_ENV=production` guard above cannot see.
    //
    // P0.2 measured what one `TYPEORM_SYNCHRONIZE=true` boot does to a
    // fully-migrated schema: 178 DROP INDEX, 120 DROP CONSTRAINT, 23 DROP
    // COLUMN, 28 DROP NOT NULL — a net loss of 32 integrity guards and the
    // DATA in 23 columns, including a clinical audit trail. The guard above
    // only stops that when `NODE_ENV` says production. It does nothing for the
    // genuinely dangerous middle ground: a staging, QA, demo, restored-from-
    // backup or shared-team database that is provisioned by migrations and
    // holds real data, but is booted with `NODE_ENV=development`.
    //
    // A populated `migrations` table is the precise, checkable signal that a
    // database is migration-owned and therefore persistent. A throwaway dev
    // database created BY synchronize has no such table (synchronize skips the
    // migration chain entirely), so the ordinary local workflow is untouched.
    await assertSynchronizeIsSafeForTarget(databaseUrl, ssl, config, logger);
    logger.warn('⚠️ TypeORM synchronize ENABLED (DEV ONLY)');
  }

  // Run migrations here — inside `useFactory`, before Nest's own
  // `TypeOrmCoreModule` initializes the runtime `DataSource` and before ANY
  // module's `onModuleInit()` fires — rather than relying on TypeORM's own
  // `migrationsRun` option. `migrationsRun` runs once per process root with
  // no cross-process coordination, so `AppModule` and `WorkerModule` booting
  // together (or N replicas of either) could race the same migration
  // (gap-closure — see docs/CACHING_QUEUES_AUDIT.md M11). Wrapping it in a
  // Postgres advisory lock here serializes every booting process without
  // changing WHEN migrations complete relative to the rest of app startup.
  //
  // P3-03: `MIGRATIONS_ON_BOOT=false` skips this and leaves schema changes to the deploy's one-off migrate
  // task (`ecs-deploy.sh` runs it, with a bounded wait, before any service rolls). Default true = unchanged.
  // The lock wait itself is bounded either way (`MIGRATION_LOCK_TIMEOUT_MS`).
  if (!synchronize) {
    if (migrationsOnBoot(config.get<string>('MIGRATIONS_ON_BOOT'))) {
      await runMigrationsWithAdvisoryLock(databaseUrl, ssl);
    } else {
      logger.log(
        'MIGRATIONS_ON_BOOT=false - not running migrations at boot (the deploy migrate task owns schema changes)',
      );
    }
  }

  // Computed once: the client-side `query_timeout` below is derived from it (P0-3).
  const statementTimeout = timeoutMs(
    config,
    poolRole,
    'DB_STATEMENT_TIMEOUT',
    poolRole === 'worker' ? 120_000 : 30_000,
  );

  return {
    type: 'postgres',
    url: databaseUrl,
    autoLoadEntities: true,
    // The `!(*.spec)` exclusion only matters when this factory resolves
    // against the TS source tree (ts-jest e2e tests) rather than the compiled
    // `dist/` output: `tsconfig.build.json` already excludes `*.spec.ts` from
    // the build, so `dist/entities/**` / `dist/migrations/**` never contain
    // one. Against source it would otherwise `require()` a `*.spec.ts` file as
    // if it were an entity/migration class — which also registers its
    // `it()`/`describe()` calls against whatever Jest test happened to
    // trigger DataSource.initialize(), and crashes with "Cannot add a test
    // after tests have started running." Applies to BOTH globs — migrations
    // has the exact same spec-file collision as entities (e.g.
    // `1730003800000-AiFinopsHardening.spec.ts` sits next to its migration).
    // MUST be a single glob (not a second `!pattern` array entry) — TypeORM's
    // DirectoryExportedClassesLoader globs each array element SEPARATELY and
    // concatenates the results, so a lone negation entry has no positive
    // match to exclude from and is silently a no-op.
    entities: [join(__dirname, '..', 'entities', '**', '!(*.spec).{ts,js}')],
    migrations: [join(__dirname, '..', 'migrations', '!(*.spec).{ts,js}')],
    synchronize,
    // Migrations already ran above (or were skipped because `synchronize` is
    // on) — NOT delegated to TypeORM's own `migrationsRun`, which has no
    // cross-process coordination (see the advisory-lock call above, M11).
    migrationsRun: false,
    // Each migration commits independently (gap-closure pass — see
    // docs/CACHING_QUEUES_AUDIT.md §0.8.3): TypeORM's default groups every
    // pending migration from one boot into a single transaction, which would
    // let a FUTURE migration that both adds and uses a new enum value in the
    // same deploy hit Postgres's "unsafe use of new value" error if it landed
    // in the same transaction as the migration that added it (see
    // OutboxHardening's `ALTER TYPE ... ADD VALUE`). 'each' closes that
    // structurally rather than by convention.
    migrationsTransactionMode: 'each',
    // `logger` (not `logging`) — a custom logger object makes TypeORM ignore
    // `logging` entirely (see `MetricsAwareTypeOrmLogger`'s docstring), so
    // the on/off + level behavior `logging` used to provide is reproduced by
    // constructing the logger with the identical value below.
    // Always a custom logger (LSA-01): with no `MetricsService` the counter is
    // simply skipped, but query errors still go through the value-free
    // `SafeTypeOrmLogger` instead of TypeORM's parameter-printing default.
    logger: new MetricsAwareTypeOrmLogger(
      metrics,
      logging ? ['query', 'error', 'warn'] : ['error'],
    ),
    ssl,
    extra: {
      // Default raised 10 → 15 (Phase 0 correction, measured — see
      // docs/CACHING_QUEUES_AUDIT.md §0.3). NOT raised to match the worker's
      // theoretical concurrency sum: the local benchmark showed acquisition
      // wait scales with the oversubscription RATIO (concurrency/poolMax), not
      // the raw concurrency number, and pool size beyond ~1.5-2x oversubscription
      // has diminishing returns for this workload. Pair this with `WORKER_ROLE`
      // (queue.constants.ts) to actually reduce the ratio for the campaign
      // dispatch hot path, rather than growing this number indefinitely — each
      // deployment (API, critical worker, dispatch worker) can still override
      // via its own DB_POOL_MAX env var, or the role-specific
      // API_DB_POOL_MAX/WORKER_DB_POOL_MAX (§0.8.6).
      max: poolMax(config, poolRole),
      min: config.get<number>('DB_POOL_MIN', 1) ?? 1,
      idleTimeoutMillis: config.get<number>('DB_POOL_IDLE_TIMEOUT', 30000),
      // FND-047 — defense-in-depth, NOT the primary fix (the primary fix is
      // UsageService.incrementIfWithinLimit's manager-threading, which removes
      // the nested-connection acquisition that caused pool exhaustion to
      // deadlock instead of merely queueing). node-postgres's own default is 0
      // (wait forever), so ANY future path that oversubscribes the pool would
      // otherwise hang indefinitely with no clear error, exactly like FND-047
      // did. A bounded wait turns that into a clear, fail-fast `ETIMEDOUT`-style
      // rejection instead of a silent, permanent hang.
      connectionTimeoutMillis: config.get<number>(
        'DB_POOL_CONNECTION_TIMEOUT',
        10000,
      ),
      // ── Server-side backstops (P0 booking remediation) ───────────────────
      //
      // node-postgres applies both of these per connection at session setup,
      // so they bound what a single session can do no matter which code path
      // opened it. They are BACKSTOPS, not tuning knobs: the remediation
      // itself is `AppointmentsService.create`'s transaction boundary. These
      // exist so the NEXT path that leaks a transaction fails loudly and
      // releases its connection, instead of holding a pool slot until someone
      // notices — which is precisely how the booking defect presented
      // (`idle in transaction` = the entire pool, `active` = 1).
      //
      // WHY MIGRATIONS ARE NOT AT RISK: they never run through this pool.
      // `runMigrationsWithAdvisoryLock` builds its own short-lived DataSource,
      // and the `migration:run` CLI uses `config/data-source.ts`; neither sets
      // `extra`, so neither inherits these. A long `CREATE INDEX` or a table
      // rewrite is structurally exempt rather than exempt by chosen value.
      //
      // CALIBRATION: across 1,090 `pg_stat_activity` samples taken during
      // every load scenario (smoke, baseline, sweep, spike, soak, write), the
      // longest ACTIVE statement observed was 0.000s. 30s therefore sits about
      // three orders of magnitude above anything this workload produces. The
      // worker gets a far larger ceiling because its jobs legitimately run
      // bulk statements (campaign recipient expansion, analytics aggregation,
      // retention sweeps) that the API never issues. Set either to `0` to
      // disable, which is Postgres's own "no limit" value.
      statement_timeout: statementTimeout,
      idle_in_transaction_session_timeout: timeoutMs(
        config,
        poolRole,
        'DB_IDLE_IN_TRANSACTION_TIMEOUT',
        poolRole === 'worker' ? 120_000 : 60_000,
      ),
      // ── Client-side bounds for a database that has gone away (P0-3) ──────
      //
      // Both backstops above are enforced BY THE SERVER, so neither can fire
      // when the server itself is gone. An RDS host or Availability Zone loss,
      // or a Multi-AZ failover whose old primary never resets the socket,
      // leaves a query waiting on a dead TCP connection until the kernel gives
      // up (~15 min of retransmissions), holding one of the pool's slots long
      // after the new primary is serving. Two client-side bounds close that:
      //   - `keepAlive`: TCP keepalive probes on pooled sockets, so a dead peer
      //     eventually raises a socket error; TypeORM then releases that client
      //     WITH the error and pg-pool discards it instead of reusing it.
      //   - `query_timeout`: node-postgres's own per-query timer. It rejects the
      //     query so the request fails fast; it does NOT cancel anything on the
      //     server, so it sits ABOVE statement_timeout (default: that + 5 s) and,
      //     on a healthy server, the server-side cancel always fires first.
      //     It follows statement_timeout: `0` there means no client timer either.
      // Migrations are not affected (their DataSource sets no `extra`, see above).
      keepAlive: true,
      keepAliveInitialDelayMillis: keepAliveDelayMs(config),
      query_timeout: timeoutMs(
        config,
        poolRole,
        'DB_QUERY_TIMEOUT',
        statementTimeout > 0 ? statementTimeout + 5_000 : 0,
      ),
    },
  } as TypeOrmModuleOptions;
}

/**
 * Env var that waives {@link assertSynchronizeIsSafeForTarget} — P0.6
 * SCOPE: the value must equal the TARGET DATABASE'S OWN NAME (from
 * `DATABASE_URL`'s path) and the host must be loopback. See
 * {@link assertSynchronizeIsSafeForTarget}'s docstring for why.
 */
export const SYNCHRONIZE_MIGRATED_DB_OVERRIDE =
  'TYPEORM_SYNCHRONIZE_ALLOW_MIGRATED_DB';

/** `localhost` / IPv4 / bracketed-or-bare IPv6 loopback — every host pattern
 *  actually used by a local or disposable-test Postgres in this repository
 *  (`.env`, `.env.example`, `docker-compose.yml`, `test/jest-e2e.env.js`,
 *  `scripts/perf/start-local-stack.md` — surveyed P0.6, all `127.0.0.1`).
 *  `docker-compose.prod.yml`'s `postgres` Compose-network hostname is
 *  deliberately NOT here: that stack sets `NODE_ENV=production`, which the
 *  guard above this function already refuses unconditionally, and a
 *  Docker-network service name is exactly the kind of host a waiver must
 *  NOT reach — it is one hop from a staging/QA deployment. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Refuses to boot with `synchronize` on against a database that migrations
 * provisioned (P0.3 RULE 3 / RULE 11.7).
 *
 * WHY A ROW COUNT AND NOT A HEURISTIC: a database whose `migrations` table
 * holds at least one row was built, at some point, by the migration chain.
 * Every schema object those migrations created that entity metadata does not
 * describe — every partial unique index, every CHECK, every raw-SQL table —
 * is one the synchronizer will DROP. That is not a risk assessment; P0.2
 * measured it. Conversely a database with no `migrations` table has only ever
 * been built by synchronize, so there is nothing for synchronize to destroy
 * and the check passes silently.
 *
 * WHY IT THROWS RATHER THAN DOWNGRADING TO MIGRATIONS: silently switching a
 * developer's box from synchronize to migrations would run 133 migrations
 * against their database without being asked. Refusing states the problem and
 * leaves the choice — rebuild, or set the override — to a human.
 *
 * FAILS OPEN ON AN UNREACHABLE DATABASE, deliberately: if the connection
 * itself is broken, the DataSource that follows will fail with the real
 * error, which is far more useful than this check's guess at one.
 *
 * THE WAIVER IS SCOPED TO ONE DATABASE ON ONE MACHINE (P0.6 / SCHEMA-011).
 * P0.3 shipped the waiver as a bare boolean — `=true` waived this guard for
 * WHATEVER database `DATABASE_URL` happened to name at boot. Measured (P0.4,
 * driving this exact factory across 13 cases): it can never reach a
 * `NODE_ENV=production` boot (the guard above this one runs first and is
 * unconditional), but it CAN waive the guard for a staging, QA, demo,
 * restored-backup or shared-team database booted as `development`/`test`/
 * unset — precisely the population this whole check exists to protect,
 * because a boolean travels with the developer's `.env` (by being copied),
 * not with the one database it was ever actually meant for.
 *
 * The fix does not remove the escape hatch — P03-004 already proved
 * converting a synchronize-built database to migrations-first does not work,
 * so a working local workflow still needs one. It removes the ability for
 * that hatch to silently follow a `DATABASE_URL` it was never scoped to:
 * the value must equal the TARGET database's own name (so a `.env` copied
 * elsewhere waives nothing there unless someone also renames that database
 * to match), and the connection must be to a LOOPBACK host (so the same
 * `.env` pointed at any remote, shared or Docker-network-hostnamed database
 * — the exact shape a staging box or a Docker Compose service takes —
 * waives nothing either). A single developer's own named local database is
 * still exactly as easy to synchronize as before this change.
 */
async function assertSynchronizeIsSafeForTarget(
  databaseUrl: string,
  ssl: boolean | TlsOptions,
  config: ConfigService,
  logger: Logger,
): Promise<void> {
  // Defense in depth: `env.validation.ts` already rejects a literal `true`
  // at boot, before this factory is ever reached — but this factory is also
  // driven directly by tooling and tests that bypass that validation (see
  // SCHEMA-007's identical rationale on `isProductionEnv`, above), so the
  // rejection is repeated here rather than assumed.
  //
  // `'false'` (the Joi default) and an unset/empty value both mean "no
  // waiver" — normalized to `''` so the truthy check below only fires for an
  // actual database-name value.
  const rawWaiver = String(
    config.get<string>(SYNCHRONIZE_MIGRATED_DB_OVERRIDE) ?? '',
  ).trim();
  const waiver = rawWaiver === 'false' ? '' : rawWaiver;

  if (waiver) {
    if (waiver === 'true') {
      throw new Error(
        `❌ ${SYNCHRONIZE_MIGRATED_DB_OVERRIDE}=true is no longer accepted — set it to the ` +
          `exact database name from DATABASE_URL instead. See env.validation.ts.`,
      );
    }

    const { name: target, hostname } = parseDatabaseUrl(databaseUrl);

    if (waiver !== target) {
      throw new Error(
        `❌ ${SYNCHRONIZE_MIGRATED_DB_OVERRIDE}="${waiver}", but DATABASE_URL names ` +
          `database "${target}" — the waiver value must equal the TARGET database's own ` +
          `name exactly (P0.6: a bare boolean used to waive this guard for whatever ` +
          `database happened to be configured, which is precisely how a waiver meant for ` +
          `one developer's local database could silently apply to a staging/QA/restored-` +
          `backup one). Set ${SYNCHRONIZE_MIGRATED_DB_OVERRIDE}="${target}" if this really ` +
          `is the one disposable database it was meant for.`,
      );
    }
    if (!LOOPBACK_HOSTS.has(hostname)) {
      throw new Error(
        `❌ ${SYNCHRONIZE_MIGRATED_DB_OVERRIDE}="${waiver}" names the correct database, but ` +
          `its host is "${hostname}", not loopback (localhost/127.0.0.1/::1). The waiver is ` +
          `restricted to a database reachable only from THIS machine — a remote host, a ` +
          `Docker Compose service name, or any shared/staging address is exactly the case ` +
          `this restriction exists to refuse, even if the database name happens to match.`,
      );
    }

    logger.warn(
      `⚠️ ${SYNCHRONIZE_MIGRATED_DB_OVERRIDE}="${waiver}" — synchronize is permitted against ` +
        `this ONE migration-provisioned database on loopback. Every schema object not ` +
        `described by entity metadata (partial unique indexes, CHECK constraints, raw-SQL ` +
        `tables) may be DROPPED on this boot.`,
    );
    return;
  }

  const probe = new DataSource({
    type: 'postgres',
    url: databaseUrl,
    ssl,
    logging: false,
  });
  let migrationCount: number | null = null;
  try {
    await probe.initialize();
    const rows = (await probe.query(
      `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public' AND tablename = 'migrations'`,
    )) as Array<{ n: number }>;
    if ((rows[0]?.n ?? 0) > 0) {
      const applied = (await probe.query(
        `SELECT count(*)::int AS n FROM public.migrations`,
      )) as Array<{ n: number }>;
      migrationCount = applied[0]?.n ?? 0;
    } else {
      migrationCount = 0;
    }
  } catch {
    migrationCount = null; // unreachable — let the real DataSource report why
  } finally {
    if (probe.isInitialized) await probe.destroy();
  }

  if (migrationCount !== null && migrationCount > 0) {
    throw new Error(
      `❌ TYPEORM_SYNCHRONIZE=true, but the target database has ${migrationCount} applied ` +
        `migration(s) — it is provisioned and owned by the migration chain.\n\n` +
        `   Refusing to boot. A synchronize run against a migrated schema DROPS every ` +
        `object entity metadata does not describe. Measured on this schema (P0.2): 178 ` +
        `DROP INDEX, 120 DROP CONSTRAINT, 23 DROP COLUMN, 28 DROP NOT NULL — a net loss of ` +
        `32 integrity guards plus the DATA in 23 columns, one of which is a clinical audit ` +
        `trail. Re-running the migrations afterwards repairs nothing: they are already ` +
        `recorded as applied.\n\n` +
        `   Choose one:\n` +
        `     • set TYPEORM_SYNCHRONIZE=false  — let migrations own this schema (recommended)\n` +
        `     • point DATABASE_URL at a throwaway database with no migration history\n` +
        `     • set ${SYNCHRONIZE_MIGRATED_DB_OVERRIDE}="${parseDatabaseUrl(databaseUrl).name || '<database name>'}" ` +
        `(P0.6: must name THIS database exactly, and DATABASE_URL's host must be loopback) ` +
        `— accept the destruction knowingly, for this one database only\n\n` +
        `   See tests/load/reports/P0.3_SCHEMA_REMEDIATION_PLAN.md and ` +
        `tests/load/reports/P0.4_PRODUCTION_REPAIR_PLAN.md § 1.`,
    );
  }
}

/** Best-effort `{name, hostname}` from a `postgres://user:pass@host:port/name`
 *  URL — never throws; a malformed `databaseUrl` has already produced, or is
 *  about to produce, its own clearer error from the real DataSource, so this
 *  helper's only job is to not add a second, worse one. */
function parseDatabaseUrl(databaseUrl: string): {
  name: string;
  hostname: string;
} {
  try {
    const parsed = new URL(databaseUrl);
    return {
      name: parsed.pathname.replace(/^\//, ''),
      hostname: parsed.hostname,
    };
  } catch {
    return { name: '', hostname: '' };
  }
}

/**
 * Role-specific timeout, following the same precedence as {@link poolMax}:
 * `API_<NAME>` / `WORKER_<NAME>` wins, then the shared `<NAME>`, then the
 * built-in default. Returns milliseconds; `0` means "no limit" (Postgres's own
 * semantics), so an operator can switch a backstop off without a code change.
 */
function timeoutMs(
  config: ConfigService,
  poolRole: 'api' | 'worker',
  name: string,
  fallback: number,
): number {
  const prefixed = config.get<number>(
    `${poolRole === 'worker' ? 'WORKER' : 'API'}_${name}`,
  );
  if (prefixed !== undefined && prefixed !== null) return Number(prefixed);
  const shared = config.get<number>(name);
  return shared !== undefined && shared !== null ? Number(shared) : fallback;
}

/**
 * TCP keepalive idle delay for pooled sockets, ms (P0-3). `DB_KEEPALIVE_INITIAL_DELAY`,
 * default 10 s. Environment values arrive as strings (not in the Joi schema), so coerce;
 * anything that is not a non-negative number falls back to the default.
 */
function keepAliveDelayMs(config: ConfigService): number {
  const raw = config.get<number | string>('DB_KEEPALIVE_INITIAL_DELAY');
  const value = raw === undefined || raw === null || raw === '' ? NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 10_000;
}

/** Role-specific pool size, falling back to the shared `DB_POOL_MAX` (default 15) when unset. */
function poolMax(config: ConfigService, poolRole: 'api' | 'worker'): number {
  const specific = config.get<number>(
    poolRole === 'worker' ? 'WORKER_DB_POOL_MAX' : 'API_DB_POOL_MAX',
  );
  return specific !== undefined && specific !== null
    ? specific
    : (config.get<number>('DB_POOL_MAX', 15) ?? 15);
}
