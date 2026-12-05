/**
 * Jest `setupFilesAfterEnv` for the unit config: runs the NPHIES `*.real-data.spec.ts` files ONE AT A TIME against
 * the shared test database, while every other spec file stays parallel.
 *
 * Why: there is exactly ONE active evidence data key per database (`UQ_data_encryption_keys_active`), several suites
 * create and delete it with their own random KEK, the rotation report scans every evidence row, and teardown switches
 * immutability triggers off (table locks). In parallel workers that produces "duplicate key" / "KEK is not available"
 * failures and deadlocks (CI run 46307225298). Production has one KEK configuration per deployment, so this is a
 * property of the shared test database, not of the application.
 *
 * Hooks registered here are root-level: this `beforeAll` runs before the file's own `describe` hooks, and this
 * `afterAll` after them, so the whole suite (including its cleanup) holds the lock. The lock is a session advisory
 * lock on a dedicated connection: if a worker dies, Postgres releases it with the connection.
 */
import { Client } from 'pg';

export const NPHIES_DB_SPEC =
  /[\\/]modules[\\/]nphies[\\/].*\.real-data\.spec\.ts$/;

/**
 * Budget for each hook and test of these files. They open a real data source and seed whole clinics, which
 * on a loaded runner (coverage, parallel workers) outlasts Jest's 5 s default: the `beforeAll` was cut off
 * and every test in the file failed with it (Deploy run 309, 51 tests). A file's own timeout still wins.
 */
export const NPHIES_DB_TIMEOUT_MS = 60_000;

const LOCK_NAME = 'jest:nphies-real-data';
/** A file may queue behind every other NPHIES suite, so the wait is far longer than a normal hook. */
const WAIT_TIMEOUT_MS = 15 * 60_000;

if (NPHIES_DB_SPEC.test(expect.getState().testPath ?? '')) {
  jest.setTimeout(NPHIES_DB_TIMEOUT_MS);
  let client: Client | undefined;

  beforeAll(async () => {
    // Required lazily: the same connection settings the suites use (it loads `.env`).
    const { SeedDataSource } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../src/seed/data-source') as typeof import('../../src/seed/data-source');
    const o = SeedDataSource.options as {
      url?: string;
      host?: string;
      port?: number;
      username?: string;
      password?: string;
      database?: string;
    };
    client = new Client(
      o.url
        ? { connectionString: o.url }
        : {
            host: o.host,
            port: o.port,
            user: o.username,
            password: o.password,
            database: o.database,
          },
    );
    await client.connect();
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [LOCK_NAME]);
  }, WAIT_TIMEOUT_MS);

  afterAll(async () => {
    await client?.end(); // closing the session releases the lock
  });
}
