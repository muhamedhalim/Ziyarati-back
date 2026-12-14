import { Logger } from '@nestjs/common';
import { DataSource, QueryRunner } from 'typeorm';
import { join } from 'node:path';
import type { TlsOptions } from 'node:tls';

import { SafeTypeOrmLogger } from '../common/logging/typeorm-safe-logger';

/**
 * Fixed Postgres advisory-lock id serializing migration runs across every
 * process root (API + worker) and every replica of each (gap-closure — see
 * docs/CACHING_QUEUES_AUDIT.md M11). `migrationsRun: !synchronize` used to be
 * set independently on both `AppModule` and `WorkerModule`'s `typeOrmFactory`
 * call, so a deploy that starts both roots together could race the same
 * migration. Arbitrary constant, just needs to be stable and unique to this
 * app's migration lock (not shared with any other advisory-lock use in this
 * codebase — none exist today).
 */
export const MIGRATION_LOCK_ID = 8_237_501_001;

/**
 * P3-03 - the lock used to be taken with the BLOCKING `pg_advisory_lock`, so a process that could not get
 * it (a long migration held by another task) waited forever: an API task stuck in boot until ECS killed
 * it for failing its health check, a deploy that "hung" instead of failing. Acquisition is now a bounded
 * poll of `pg_try_advisory_lock` that fails with a clear message when the deadline passes. Nothing has
 * been changed at that point, so a retry (or a rollback) is always safe.
 */
export const DEFAULT_BOOT_LOCK_TIMEOUT_MS = 5 * 60_000;
/** The standalone migrator may legitimately queue behind a boot-time run; it gets the deploy-sized budget. */
export const DEFAULT_CLI_LOCK_TIMEOUT_MS = 30 * 60_000;
const LOCK_POLL_MS = 1_000;
const LOCK_WAIT_LOG_EVERY_MS = 30_000;

export class MigrationLockTimeoutError extends Error {
  constructor(public readonly waitedMs: number) {
    super(
      `Could not acquire the migration lock within ${Math.round(waitedMs / 1000)}s: another process ` +
        `(a migrate task, or a booting API/worker) is holding it. Nothing was changed. Look for a ` +
        `long-running migration: SELECT pid, state, now() - query_start AS running_for FROM pg_stat_activity ` +
        `WHERE pid IN (SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND objid = ${MIGRATION_LOCK_ID % 2 ** 32}).`,
    );
    this.name = 'MigrationLockTimeoutError';
  }
}

/** Positive integer milliseconds from an env string; anything else (unset, 0, junk) falls back. */
export function resolveLockTimeoutMs(
  raw: string | undefined,
  fallbackMs: number,
): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallbackMs;
}

/** `MIGRATIONS_ON_BOOT` (default true = the long-standing behaviour). Only the exact string "false" disables. */
export function migrationsOnBoot(raw: string | undefined): boolean {
  return (raw ?? 'true').trim().toLowerCase() !== 'false';
}

export interface LockWaitOptions {
  timeoutMs: number;
  pollMs?: number;
  /** Test seams. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  logger?: Pick<Logger, 'warn'>;
}

/**
 * Polls `pg_try_advisory_lock` on `queryRunner`'s connection until it is granted or `timeoutMs` passes
 * (then throws {@link MigrationLockTimeoutError}). Session-scoped, exactly like the blocking call it
 * replaces: the caller must release on the same runner, and Postgres drops it if the process dies.
 */
export async function acquireMigrationLock(
  queryRunner: QueryRunner,
  options: LockWaitOptions,
): Promise<void> {
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? LOCK_POLL_MS;
  const started = now();
  let lastLoggedAt = started;
  for (;;) {
    const rows = (await queryRunner.query(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [MIGRATION_LOCK_ID],
    )) as Array<{ locked?: boolean }> | undefined;
    if (rows?.[0]?.locked === true) return;
    const waited = now() - started;
    if (waited >= options.timeoutMs) {
      throw new MigrationLockTimeoutError(waited);
    }
    if (options.logger && now() - lastLoggedAt >= LOCK_WAIT_LOG_EVERY_MS) {
      lastLoggedAt = now();
      options.logger.warn(
        `waiting for the migration lock (held by another process) - ${Math.round(waited / 1000)}s of ${Math.round(options.timeoutMs / 1000)}s used`,
      );
    }
    await sleep(Math.min(pollMs, Math.max(1, options.timeoutMs - waited)));
  }
}

/**
 * Infra readiness P1-5 (2026-12-14) - a DDL lock wait must fail the deploy, not stall production.
 *
 * `ALTER TABLE` needs an ACCESS EXCLUSIVE lock. While it waits for one (behind a long query or an
 * open transaction), every new query on that table queues behind it: a migration that cannot get its
 * lock takes the table, and so the API, down with it. `lock_timeout` turns that wait into an error
 * after a few seconds; the migration's transaction rolls back, the deploy stops before any service
 * rolls (`ecs-deploy.sh`), and it can simply be retried at a quieter moment.
 *
 * Scope, deliberately narrow:
 *  - Only migrations that run in their OWN transaction (TypeORM `migrationsTransactionMode: 'each'`
 *    opens it immediately before `up()`), via `SET LOCAL`, so the setting dies with that transaction.
 *  - NOT `transaction = false` migrations: those are the `CREATE INDEX CONCURRENTLY` ones, and a lock
 *    timeout during CONCURRENTLY's wait phases leaves an INVALID index behind (which a later
 *    `IF NOT EXISTS` would then silently skip). They manage their own waits.
 *  - A migration can still override it: its own `SET LOCAL lock_timeout` comes later and wins.
 * `MIGRATION_DDL_LOCK_TIMEOUT` (Postgres interval: `5s`, `500ms`, `1min`) changes it; `0` or `off` disables.
 */
export const DEFAULT_MIGRATION_DDL_LOCK_TIMEOUT = '5s';
const WRAPPED = Symbol('ddlLockTimeoutWrapped');

/** The configured DDL lock timeout as a safe SQL literal, or null when disabled. Junk falls back to the default. */
export function resolveDdlLockTimeout(raw: string | undefined): string | null {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return DEFAULT_MIGRATION_DDL_LOCK_TIMEOUT;
  if (value === '0' || value === 'off') return null;
  return /^[1-9][0-9]{0,6}(ms|s|min)?$/.test(value)
    ? value
    : DEFAULT_MIGRATION_DDL_LOCK_TIMEOUT;
}

type MigrationInstance = {
  transaction?: boolean;
  up: (q: QueryRunner) => Promise<unknown>;
  down: (q: QueryRunner) => Promise<unknown>;
  [WRAPPED]?: true;
};

/**
 * Prefixes `up`/`down` of every transactional migration of an initialised `DataSource` with
 * `SET LOCAL lock_timeout` (see above). Idempotent; returns how many migrations it wrapped now.
 */
export function applyDdlLockTimeout(
  dataSource: DataSource,
  timeout: string | null = resolveDdlLockTimeout(
    process.env.MIGRATION_DDL_LOCK_TIMEOUT,
  ),
): number {
  if (timeout === null) return 0;
  let wrapped = 0;
  const migrations = (dataSource.migrations ?? []) as unknown as MigrationInstance[];
  for (const migration of migrations) {
    if (migration.transaction === false || migration[WRAPPED]) continue;
    for (const method of ['up', 'down'] as const) {
      const original = migration[method].bind(migration);
      migration[method] = async (queryRunner: QueryRunner) => {
        // Outside a transaction SET LOCAL does nothing (bar a WARNING), so only inside one.
        if (queryRunner.isTransactionActive) {
          await queryRunner.query(`SET LOCAL lock_timeout = '${timeout}'`);
        }
        return original(queryRunner);
      };
    }
    migration[WRAPPED] = true;
    wrapped++;
  }
  return wrapped;
}

/**
 * Runs `fn` while holding the migration advisory lock on a DEDICATED connection of an already
 * initialised `DataSource`. Used by the standalone migrator (CR-11): the boot-time runner above
 * serialises on this lock, but `migrate.js run` used to call `runMigrations()` bare, so a deploy's
 * migrate task could race an API/worker task booting at the same moment (double-applied DDL, a
 * failed boot, INVALID `CONCURRENTLY` indexes). The lock is session-scoped, so acquire and
 * release share one `QueryRunner`; Postgres drops it if this process dies.
 */
export async function withMigrationAdvisoryLock<T>(
  dataSource: DataSource,
  fn: () => Promise<T>,
  options: Partial<LockWaitOptions> = {},
): Promise<T> {
  applyDdlLockTimeout(dataSource); // P1-5: bounded DDL lock waits for run and revert alike
  const queryRunner = dataSource.createQueryRunner();
  await queryRunner.connect();
  try {
    await acquireMigrationLock(queryRunner, {
      logger: new Logger('MigrationRunner'),
      timeoutMs: resolveLockTimeoutMs(
        process.env.MIGRATION_LOCK_TIMEOUT_MS,
        DEFAULT_CLI_LOCK_TIMEOUT_MS,
      ),
      ...options,
    });
    try {
      return await fn();
    } finally {
      await queryRunner.query('SELECT pg_advisory_unlock($1)', [
        MIGRATION_LOCK_ID,
      ]);
    }
  } finally {
    await queryRunner.release();
  }
}

/**
 * Runs pending migrations serialized behind `pg_advisory_lock`, using a
 * SEPARATE, short-lived `DataSource` dedicated to the migration step (same
 * pattern TypeORM's own CLI uses — see `data-source.ts`) rather than the
 * Nest-managed runtime `DataSource`. This is called from inside
 * `typeOrmFactory`'s `useFactory` — i.e. BEFORE Nest's `TypeOrmCoreModule`
 * initializes the real `DataSource` and before ANY other module's
 * `onModuleInit()` runs (some, e.g. `FeatureCatalogBootstrap`, write rows on
 * boot and need the migrated schema to already exist) — so this preserves
 * the exact "migrations complete before the app does anything else"
 * ordering `migrationsRun: true` used to give, while adding the missing
 * cross-process serialization.
 *
 * `pg_advisory_lock` is session-scoped: acquire and release MUST happen on
 * the same physical connection, so a dedicated `QueryRunner` (not the
 * pooled `DataSource.query()`, which can hand different calls different
 * connections) holds it for the whole critical section. If a holder crashes
 * mid-migration, Postgres releases the lock automatically when that
 * session's connection drops — a stuck lock cannot outlive its process.
 */
export async function runMigrationsWithAdvisoryLock(
  databaseUrl: string,
  ssl: boolean | TlsOptions,
  lockOptions: Partial<LockWaitOptions> = {},
): Promise<void> {
  const logger = new Logger('MigrationRunner');
  const migrationDataSource = new DataSource({
    type: 'postgres',
    url: databaseUrl,
    migrations: [join(__dirname, '..', 'migrations', '!(*.spec).{ts,js}')],
    migrationsTransactionMode: 'each',
    // ZT-012: caller-supplied policy from the single shared
    // `databaseSslOptions()` helper (config/database-ssl.ts) — this is the
    // connection that opens FIRST on any boot, before the runtime
    // DataSource exists, so it must never diverge from it.
    ssl,
    // LSA-01: TypeORM's default console logger prints failing statements
    // with every bound parameter; the safe logger writes SQLSTATE/table only.
    logger: new SafeTypeOrmLogger(['error']),
  });

  await migrationDataSource.initialize();
  applyDdlLockTimeout(migrationDataSource); // P1-5: bounded DDL lock waits
  const queryRunner = migrationDataSource.createQueryRunner();
  await queryRunner.connect();
  try {
    await acquireMigrationLock(queryRunner, {
      logger,
      timeoutMs: resolveLockTimeoutMs(
        process.env.MIGRATION_LOCK_TIMEOUT_MS,
        DEFAULT_BOOT_LOCK_TIMEOUT_MS,
      ),
      ...lockOptions,
    });
    try {
      const executed = await migrationDataSource.runMigrations();
      if (executed.length > 0) {
        logger.log(
          `ran ${executed.length} migration(s): ${executed.map((m) => m.name).join(', ')}`,
        );
      }
    } finally {
      await queryRunner.query('SELECT pg_advisory_unlock($1)', [
        MIGRATION_LOCK_ID,
      ]);
    }
  } finally {
    await queryRunner.release();
    await migrationDataSource.destroy();
  }
}
