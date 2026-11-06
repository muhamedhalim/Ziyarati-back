const queryRunner = {
  connect: jest.fn().mockResolvedValue(undefined),
  // pg_try_advisory_lock answers one row; the unlock answers whatever.
  query: jest.fn().mockResolvedValue([{ locked: true }]),
  release: jest.fn().mockResolvedValue(undefined),
};

const dataSourceInstance = {
  initialize: jest.fn().mockResolvedValue(undefined),
  createQueryRunner: jest.fn().mockReturnValue(queryRunner),
  runMigrations: jest.fn().mockResolvedValue([]),
  destroy: jest.fn().mockResolvedValue(undefined),
};

jest.mock('typeorm', () => ({
  DataSource: jest.fn().mockImplementation(() => dataSourceInstance),
  // SafeTypeOrmLogger (LSA-01) builds its dev-only echo delegate from this.
  AdvancedConsoleLogger: jest.fn().mockImplementation(() => ({})),
}));

import { DataSource } from 'typeorm';
import {
  DEFAULT_BOOT_LOCK_TIMEOUT_MS,
  DEFAULT_CLI_LOCK_TIMEOUT_MS,
  MIGRATION_LOCK_ID,
  MigrationLockTimeoutError,
  acquireMigrationLock,
  migrationsOnBoot,
  resolveLockTimeoutMs,
  runMigrationsWithAdvisoryLock,
  withMigrationAdvisoryLock,
} from './run-migrations-with-lock';

describe('runMigrationsWithAdvisoryLock', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    dataSourceInstance.initialize.mockResolvedValue(undefined);
    dataSourceInstance.createQueryRunner.mockReturnValue(queryRunner);
    dataSourceInstance.runMigrations.mockResolvedValue([]);
    dataSourceInstance.destroy.mockResolvedValue(undefined);
    queryRunner.connect.mockResolvedValue(undefined);
    queryRunner.query.mockResolvedValue([{ locked: true }]);
    queryRunner.release.mockResolvedValue(undefined);
  });

  it('acquires the advisory lock, runs migrations, releases the lock, and tears down the dedicated DataSource', async () => {
    await runMigrationsWithAdvisoryLock('postgres://localhost/db', false);

    expect(DataSource).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'postgres',
        url: 'postgres://localhost/db',
      }),
    );
    expect(dataSourceInstance.initialize).toHaveBeenCalled();
    expect(queryRunner.connect).toHaveBeenCalled();

    const calls = queryRunner.query.mock.calls.map((c) => c[0]);
    expect(calls[0]).toContain('pg_try_advisory_lock');
    expect(calls[calls.length - 1]).toContain('pg_advisory_unlock');

    expect(dataSourceInstance.runMigrations).toHaveBeenCalled();
    // lock acquired before migrations run, released after
    const lockCallIndex = calls.findIndex((c) =>
      c.includes('pg_try_advisory_lock'),
    );
    const unlockCallIndex = calls.findIndex((c) =>
      c.includes('pg_advisory_unlock'),
    );
    expect(lockCallIndex).toBeLessThan(unlockCallIndex);

    expect(queryRunner.release).toHaveBeenCalled();
    expect(dataSourceInstance.destroy).toHaveBeenCalled();
  });

  it('still releases the advisory lock and tears down the DataSource if runMigrations throws', async () => {
    dataSourceInstance.runMigrations.mockRejectedValueOnce(
      new Error('migration failed'),
    );

    await expect(
      runMigrationsWithAdvisoryLock('postgres://localhost/db', false),
    ).rejects.toThrow('migration failed');

    const calls = queryRunner.query.mock.calls.map((c) => c[0]);
    expect(calls.some((c) => c.includes('pg_advisory_unlock'))).toBe(true);
    expect(queryRunner.release).toHaveBeenCalled();
    expect(dataSourceInstance.destroy).toHaveBeenCalled();
  });

  // ZT-012: the isProduction → ssl-options DECISION now lives entirely in
  // the single shared `databaseSslOptions()` helper (database-ssl.spec.ts) —
  // this function's own responsibility is just to pass whatever `ssl` value
  // its caller computed straight through to the DataSource it constructs,
  // unchanged, so the migration DataSource can never diverge from the
  // runtime one.
  it('passes the caller-supplied ssl value straight through, unchanged', async () => {
    await runMigrationsWithAdvisoryLock('postgres://localhost/db', {
      rejectUnauthorized: true,
      ca: 'test-ca-content',
    });
    expect(DataSource).toHaveBeenCalledWith(
      expect.objectContaining({
        ssl: { rejectUnauthorized: true, ca: 'test-ca-content' },
      }),
    );

    await runMigrationsWithAdvisoryLock('postgres://localhost/db', false);
    expect(DataSource).toHaveBeenCalledWith(
      expect.objectContaining({ ssl: false }),
    );
  });
});

describe('withMigrationAdvisoryLock (standalone migrator, CR-11)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    dataSourceInstance.createQueryRunner.mockReturnValue(queryRunner);
    queryRunner.connect.mockResolvedValue(undefined);
    queryRunner.query.mockResolvedValue([{ locked: true }]);
    queryRunner.release.mockResolvedValue(undefined);
  });

  it('takes the lock, runs the work, then unlocks and releases - in that order, on one connection', async () => {
    const order: string[] = [];
    queryRunner.query.mockImplementation(async (sql: string) => {
      order.push(sql.includes('unlock') ? 'unlock' : 'lock');
      return [{ locked: true }];
    });
    const result = await withMigrationAdvisoryLock(dataSourceInstance as never, async () => {
      order.push('work');
      return 42;
    });

    expect(result).toBe(42);
    expect(order).toEqual(['lock', 'work', 'unlock']);
    expect(queryRunner.query).toHaveBeenCalledWith('SELECT pg_try_advisory_lock($1) AS locked', [MIGRATION_LOCK_ID]);
    expect(queryRunner.release).toHaveBeenCalledTimes(1);
  });

  it('still unlocks and releases when the work throws, and rethrows', async () => {
    await expect(
      withMigrationAdvisoryLock(dataSourceInstance as never, async () => {
        throw new Error('migration failed');
      }),
    ).rejects.toThrow('migration failed');
    expect(queryRunner.query).toHaveBeenCalledWith('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
    expect(queryRunner.release).toHaveBeenCalledTimes(1);
  });

  it('uses the SAME lock id as the boot-time runner', async () => {
    await runMigrationsWithAdvisoryLock('postgres://localhost/db', false);
    expect(queryRunner.query).toHaveBeenCalledWith('SELECT pg_try_advisory_lock($1) AS locked', [MIGRATION_LOCK_ID]);
  });
});

describe('acquireMigrationLock (P3-03: the wait is bounded)', () => {
  /** A fake clock that only advances when the code sleeps, so no real time passes. */
  function clock() {
    let t = 0;
    return {
      now: () => t,
      sleep: jest.fn(async (ms: number) => {
        t += ms;
      }),
    };
  }
  const runner = (answers: boolean[]) => {
    const q = jest.fn(async () => [{ locked: answers.length > 1 ? answers.shift() : answers[0] }]);
    return { query: q } as unknown as Parameters<typeof acquireMigrationLock>[0] & { query: jest.Mock };
  };

  it('returns immediately when the lock is free (one try, no sleep)', async () => {
    const c = clock();
    const r = runner([true]);
    await acquireMigrationLock(r, { timeoutMs: 60_000, ...c });
    expect(r.query).toHaveBeenCalledTimes(1);
    expect(c.sleep).not.toHaveBeenCalled();
  });

  it('polls (does not block) until another holder releases it', async () => {
    const c = clock();
    const r = runner([false, false, true]);
    await acquireMigrationLock(r, { timeoutMs: 60_000, pollMs: 1000, ...c });
    expect(r.query).toHaveBeenCalledTimes(3);
    expect(c.sleep).toHaveBeenCalledTimes(2);
  });

  it('fails with a clear, bounded error when the holder never lets go - it does not hang', async () => {
    const c = clock();
    const r = runner([false]);
    const err = await acquireMigrationLock(r, { timeoutMs: 5000, pollMs: 1000, ...c }).catch((e) => e);
    expect(err).toBeInstanceOf(MigrationLockTimeoutError);
    expect(err.message).toContain('Could not acquire the migration lock within 5s');
    expect(err.message).toContain('Nothing was changed');
    // Polled a bounded number of times, then stopped.
    expect(r.query.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('warns while waiting, at most every 30 s', async () => {
    let t = 0;
    const warn = jest.fn();
    const q = jest
      .fn()
      .mockResolvedValueOnce([{ locked: false }])
      .mockResolvedValueOnce([{ locked: false }])
      .mockResolvedValue([{ locked: true }]);
    await acquireMigrationLock({ query: q } as never, {
      timeoutMs: 120_000,
      logger: { warn },
      now: () => t,
      // Each sleep advances the clock 31 s, so the second poll is past the 30 s warning interval.
      sleep: async () => {
        t += 31_000;
      },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('waiting for the migration lock');
  });
});

describe('lock timeout wiring (P3-03)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    dataSourceInstance.createQueryRunner.mockReturnValue(queryRunner);
    queryRunner.connect.mockResolvedValue(undefined);
    queryRunner.release.mockResolvedValue(undefined);
  });

  it('a boot run that cannot get the lock runs NO migrations, never unlocks a lock it does not hold, and cleans up', async () => {
    queryRunner.query.mockResolvedValue([{ locked: false }]);
    await expect(
      runMigrationsWithAdvisoryLock('postgres://localhost/db', false, {
        timeoutMs: 30,
        pollMs: 5,
      }),
    ).rejects.toBeInstanceOf(MigrationLockTimeoutError);
    expect(dataSourceInstance.runMigrations).not.toHaveBeenCalled();
    const calls = queryRunner.query.mock.calls.map((c) => String(c[0]));
    expect(calls.some((c) => c.includes('pg_advisory_unlock'))).toBe(false);
    expect(queryRunner.release).toHaveBeenCalled();
    expect(dataSourceInstance.destroy).toHaveBeenCalled();
  });

  it('the standalone migrator also fails fast instead of waiting forever', async () => {
    queryRunner.query.mockResolvedValue([{ locked: false }]);
    const work = jest.fn();
    await expect(
      withMigrationAdvisoryLock(dataSourceInstance as never, work, { timeoutMs: 30, pollMs: 5 }),
    ).rejects.toBeInstanceOf(MigrationLockTimeoutError);
    expect(work).not.toHaveBeenCalled();
    expect(queryRunner.release).toHaveBeenCalledTimes(1);
  });

  it('timeouts come from MIGRATION_LOCK_TIMEOUT_MS, with a bigger default for the deploy migrator', () => {
    expect(resolveLockTimeoutMs('45000', 1)).toBe(45000);
    for (const bad of [undefined, '', '0', '-5', 'abc']) {
      expect(resolveLockTimeoutMs(bad, DEFAULT_BOOT_LOCK_TIMEOUT_MS)).toBe(DEFAULT_BOOT_LOCK_TIMEOUT_MS);
    }
    expect(DEFAULT_CLI_LOCK_TIMEOUT_MS).toBeGreaterThan(DEFAULT_BOOT_LOCK_TIMEOUT_MS);
  });
});

describe('MIGRATIONS_ON_BOOT (P3-03)', () => {
  it('defaults to ON so nothing changes unless it is explicitly set to false', () => {
    expect(migrationsOnBoot(undefined)).toBe(true);
    expect(migrationsOnBoot('')).toBe(true);
    expect(migrationsOnBoot('true')).toBe(true);
    expect(migrationsOnBoot('0')).toBe(true); // only the exact word disables - no surprising truthiness
    expect(migrationsOnBoot('false')).toBe(false);
    expect(migrationsOnBoot(' FALSE ')).toBe(false);
  });
});
