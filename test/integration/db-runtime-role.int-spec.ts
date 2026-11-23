/**
 * REAL-DATABASE integration test — SIA-10, the least-privilege runtime database role.
 *
 * Builds a throwaway database the way production is laid out: a schema-owner role runs the
 * FULL migration chain (as the deploy's migrate task does), and `ziyarati_runtime` — the role
 * the API and worker connect as — receives its privileges from migration
 * 1730186000000-DbRuntimeRole. Then, connected AS THE RUNTIME ROLE, it proves:
 *
 *  - what the application does still works: SELECT / INSERT / UPDATE / DELETE, sequences,
 *    every start-up bootstrap (no DDL issued, no guard failure, pgvector still available)
 *    and the read-only 43-guard catalog check;
 *  - what an injection or code-execution bug would want is refused by PostgreSQL itself:
 *    DDL, TRUNCATE, dropping / disabling / replacing the append-only ledger and finance
 *    triggers, `session_replication_role = replica`, role and privilege changes;
 *  - the append-only triggers keep enforcing against the runtime role;
 *  - a table a future migration creates is usable at once (default privileges), still
 *    without TRUNCATE.
 *
 * Needs a DISPOSABLE PostgreSQL server with pgvector whose DATABASE_URL user is a superuser
 * (CI service container, or `docker run pgvector/pgvector:pg17`). It creates two cluster
 * roles and refuses to run if `ziyarati_runtime` already exists — it never alters a role it
 * did not create. Everything it creates is dropped afterwards.
 *
 * Run: DATABASE_URL=postgres://postgres:pw@127.0.0.1:55432/postgres \
 *      npx jest --config test/jest-integration.json test/integration/db-runtime-role.int-spec.ts
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { DB_RUNTIME_ROLE } from '../../src/config/db-runtime-role';
import { SchemaGuardRegistry } from '../../src/config/schema-guard.registry';
import { SchemaGuardCatalogService } from '../../src/config/schema-guard-catalog.service';
import { resolveSchemaDdlMode } from '../../src/config/schema-ddl-policy';
import { DbRuntimeRole1730186000000 } from '../../src/migrations/1730186000000-DbRuntimeRole';
import { AiToolCallsBootstrap } from '../../src/modules/ai/tools/ai-tool-calls.bootstrap';
import { AnalyticsSchemaBootstrap } from '../../src/modules/analytics/analytics-schema.bootstrap';
import { BillingUpgradeBootstrap } from '../../src/modules/billing-upgrades/billing-upgrade.bootstrap';
import { ConversationsSchemaBootstrap } from '../../src/modules/conversations/conversations-schema.bootstrap';
import { PaymentsSchemaBootstrap } from '../../src/modules/payments/payments-schema.bootstrap';
import { PlatformBillingBootstrap } from '../../src/modules/subscription-billing/platform-billing.bootstrap';
import { PgVectorBootstrapService } from '../../src/modules/ai/rag/pgvector-bootstrap.service';
import { AiMemoryVectorService } from '../../src/modules/ai-memory/ai-memory-vector.service';
import {
  FINANCE_GUARD_TRIGGERS,
  withFinanceGuardsOff,
} from '../../src/modules/data-governance/finance-immutable-tables';
import { infraUnavailable } from '../utils/require-infra';
import { PgFactory } from './support/pg-factory';

const TEST_DB = 'ziyarati_inttest_runtime_role';
const OWNER_ROLE = 'zt_inttest_schema_owner';
const BASE = process.env.DATABASE_URL ?? '';

const ownerPassword = randomBytes(18).toString('hex');
const runtimePassword = randomBytes(18).toString('hex');

function urlFor(db: string, user?: string, password?: string): string {
  const u = new URL(BASE);
  u.pathname = `/${db}`;
  if (user) {
    u.username = user;
    u.password = password ?? '';
  }
  return u.toString();
}

const migrationsGlob = join(
  process.cwd(),
  'src',
  'migrations',
  '!(*.spec).{ts,js}',
);
const entitiesGlob = join(
  process.cwd(),
  'src',
  'entities',
  '**',
  '!(*.spec).ts',
);

let owner: DataSource;
let runtime: DataSource;
let available = false;
let createdRoles = false;

const DENIED =
  /permission denied|must be owner|must be superuser|insufficient privilege/i;

const config = {
  get: (key: string, fallback?: unknown) =>
    key === 'AI_PGVECTOR_ENABLED' ? 'true' : fallback,
} as unknown as ConfigService;

async function asSuperuser<T>(db: string, fn: (c: Client) => Promise<T>) {
  const c = new Client({ connectionString: urlFor(db) });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  if (!BASE) {
    infraUnavailable('A disposable Postgres (DATABASE_URL)');
    return;
  }
  try {
    const ready = await asSuperuser('postgres', async (c) => {
      const su = await c.query(
        `SELECT rolsuper FROM pg_roles WHERE rolname = current_user`,
      );
      if (!su.rows[0]?.rolsuper) return 'DATABASE_URL user is not a superuser';
      const existing = await c.query(
        `SELECT 1 FROM pg_roles WHERE rolname = $1`,
        [DB_RUNTIME_ROLE],
      );
      if (existing.rowCount) {
        return `role ${DB_RUNTIME_ROLE} already exists on this server — use a disposable server`;
      }
      const vector = await c.query(
        `SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`,
      );
      if (!vector.rowCount) return 'pgvector is not available on this server';
      await c.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
      await c.query(`DROP ROLE IF EXISTS ${OWNER_ROLE}`);
      await c.query(
        `CREATE ROLE ${OWNER_ROLE} LOGIN PASSWORD '${ownerPassword}'`,
      );
      // Migration PgStatStatements reads `shared_preload_libraries`; on RDS the migration
      // role reads it through rds_superuser's pg_read_all_settings membership.
      await c.query(`GRANT pg_read_all_settings TO ${OWNER_ROLE}`);
      await c.query(
        `CREATE ROLE ${DB_RUNTIME_ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${runtimePassword}'`,
      );
      createdRoles = true;
      await c.query(`CREATE DATABASE ${TEST_DB} OWNER ${OWNER_ROLE}`);
      return null;
    });
    if (ready) {
      infraUnavailable('A disposable Postgres superuser', ready);
      return;
    }
    // Production layout: the app role owns schema `public`; extensions are installed by an
    // administrator (rds_superuser on RDS), not by the migration role.
    await asSuperuser(TEST_DB, async (c) => {
      await c.query(`ALTER SCHEMA public OWNER TO ${OWNER_ROLE}`);
      for (const ext of ['uuid-ossp', 'vector', 'btree_gist', 'pg_trgm']) {
        await c.query(`CREATE EXTENSION IF NOT EXISTS "${ext}"`);
      }
      await c.query(
        `GRANT CONNECT ON DATABASE ${TEST_DB} TO ${DB_RUNTIME_ROLE}`,
      );
    });
  } catch (e) {
    infraUnavailable(
      'A disposable Postgres (DATABASE_URL)',
      (e as Error).message,
    );
    return;
  }

  owner = new DataSource({
    type: 'postgres',
    url: urlFor(TEST_DB, OWNER_ROLE, ownerPassword),
    entities: [entitiesGlob],
    migrations: [migrationsGlob],
    migrationsTransactionMode: 'each',
    synchronize: false,
    logging: false,
  });
  await owner.initialize();
  await owner.runMigrations();

  runtime = new DataSource({
    type: 'postgres',
    url: urlFor(TEST_DB, DB_RUNTIME_ROLE, runtimePassword),
    entities: [entitiesGlob],
    synchronize: false,
    logging: false,
  });
  await runtime.initialize();
  available = true;
}, 600_000);

afterAll(async () => {
  if (runtime?.isInitialized) await runtime.destroy();
  if (owner?.isInitialized) await owner.destroy();
  if (!BASE || !createdRoles) return;
  await asSuperuser('postgres', async (c) => {
    await c.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await c.query(`DROP ROLE IF EXISTS ${DB_RUNTIME_ROLE}`);
    await c.query(`DROP ROLE IF EXISTS ${OWNER_ROLE}`);
  });
}, 120_000);

const guard = (name: string, fn: () => Promise<void>, timeout = 60_000) =>
  it(
    name,
    async () => {
      if (!available) return;
      await fn();
    },
    timeout,
  );

async function bootAll(ds: DataSource, registry: SchemaGuardRegistry) {
  await new AiToolCallsBootstrap(ds, registry).onApplicationBootstrap();
  await new AnalyticsSchemaBootstrap(ds, registry).onApplicationBootstrap();
  await new BillingUpgradeBootstrap(ds, registry).onApplicationBootstrap();
  await new ConversationsSchemaBootstrap(ds, registry).onApplicationBootstrap();
  await new PaymentsSchemaBootstrap(ds, registry).onApplicationBootstrap();
  await new PlatformBillingBootstrap(ds, registry).onApplicationBootstrap();
  await new SchemaGuardCatalogService(ds, registry).onApplicationBootstrap();
  const kb = new PgVectorBootstrapService(ds, config);
  await kb.onApplicationBootstrap();
  const memory = new AiMemoryVectorService(ds, config);
  await memory.onApplicationBootstrap();
  return { kb, memory };
}

describe('SIA-10 runtime role — privilege boundary from the catalog', () => {
  guard(
    'the services see themselves as the runtime (non-owner) role; the migrate role as owner',
    async () => {
      expect(await resolveSchemaDdlMode(runtime)).toBe('runtime');
      expect(await resolveSchemaDdlMode(owner)).toBe('owner');
    },
  );

  guard(
    'has no elevated attribute, owns nothing and is not a member of the owner',
    async () => {
      const [r] = await owner.query(
        `SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication,
              pg_has_role($1, $2, 'MEMBER') AS member
         FROM pg_roles WHERE rolname = $1`,
        [DB_RUNTIME_ROLE, OWNER_ROLE],
      );
      expect(r).toEqual({
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolbypassrls: false,
        rolreplication: false,
        member: false,
      });
      const owned = await owner.query(
        `SELECT c.relname FROM pg_class c WHERE c.relowner = $1::regrole
       UNION ALL SELECT p.proname FROM pg_proc p WHERE p.proowner = $1::regrole`,
        [DB_RUNTIME_ROLE],
      );
      expect(owned).toEqual([]);
    },
  );

  guard(
    'has DML on every table, SELECT only on migrations, and nothing structural anywhere',
    async () => {
      const rows: Array<{
        t: string;
        s: boolean;
        i: boolean;
        u: boolean;
        d: boolean;
        x: boolean;
        r: boolean;
        g: boolean;
      }> = await owner.query(
        `SELECT c.relname AS t,
                has_table_privilege($1, c.oid, 'SELECT') AS s, has_table_privilege($1, c.oid, 'INSERT') AS i,
                has_table_privilege($1, c.oid, 'UPDATE') AS u, has_table_privilege($1, c.oid, 'DELETE') AS d,
                has_table_privilege($1, c.oid, 'TRUNCATE') AS x, has_table_privilege($1, c.oid, 'REFERENCES') AS r,
                has_table_privilege($1, c.oid, 'TRIGGER') AS g
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
        [DB_RUNTIME_ROLE],
      );
      expect(rows.length).toBeGreaterThan(150);
      const structural = rows.filter((r) => r.x || r.r || r.g).map((r) => r.t);
      expect(structural).toEqual([]);
      const missingDml = rows
        .filter((r) => r.t !== 'migrations' && !(r.s && r.i && r.u && r.d))
        .map((r) => r.t);
      expect(missingDml).toEqual([]);
      expect(rows.find((r) => r.t === 'migrations')).toMatchObject({
        s: true,
        i: false,
        u: false,
        d: false,
      });

      const [schema] = await owner.query(
        `SELECT has_schema_privilege($1, 'public', 'CREATE') AS create_schema_obj,
              has_schema_privilege($1, 'public', 'USAGE') AS usage,
              has_database_privilege($1, current_database(), 'CREATE') AS create_schema`,
        [DB_RUNTIME_ROLE],
      );
      expect(schema).toEqual({
        create_schema_obj: false,
        usage: true,
        create_schema: false,
      });

      const seqs: Array<{ name: string; ok: boolean }> = await owner.query(
        `SELECT c.relname AS name, has_sequence_privilege($1, c.oid, 'USAGE') AS ok
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'S'`,
        [DB_RUNTIME_ROLE],
      );
      expect(seqs.length).toBeGreaterThan(0);
      expect(seqs.filter((s) => !s.ok)).toEqual([]);
    },
  );

  guard(
    'the migration is idempotent: running it again changes nothing and does not fail',
    async () => {
      const qr = owner.createQueryRunner();
      await qr.connect();
      try {
        await qr.startTransaction();
        await new DbRuntimeRole1730186000000().up(qr);
        await qr.commitTransaction();
      } finally {
        await qr.release();
      }
      const [{ n }] = await owner.query(
        `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
        WHERE ns.nspname = 'public' AND c.relkind IN ('r','p') AND has_table_privilege($1, c.oid, 'TRUNCATE')`,
        [DB_RUNTIME_ROLE],
      );
      expect(n).toBe(0);
    },
  );
});

describe('SIA-10 runtime role — authorized operations succeed', () => {
  guard('reads and writes rows: insert, select, update, delete', async () => {
    const factory = new PgFactory(runtime);
    await factory.load();
    const world = factory.world();
    const tenantId = await world.make('tenants');
    const customerId = await world.make('customers', { tenantId });

    await runtime.query(
      `UPDATE customers SET full_name = 'runtime-update' WHERE id = $1`,
      [customerId],
    );
    const [row] = await runtime.query(
      `SELECT full_name FROM customers WHERE id = $1`,
      [customerId],
    );
    expect(row.full_name).toBe('runtime-update');

    const deleted = await runtime.query(`DELETE FROM customers WHERE id = $1`, [
      customerId,
    ]);
    expect(deleted[1]).toBe(1);
  });

  guard('uses sequences (nextval) and identity columns', async () => {
    const [{ v }] = await runtime.query(
      `SELECT nextval('support_ticket_number_seq')::bigint AS v`,
    );
    expect(Number(v)).toBeGreaterThanOrEqual(1000);
  });

  guard(
    'appends to the payment ledger, but the append-only trigger still refuses UPDATE and DELETE',
    async () => {
      const factory = new PgFactory(runtime);
      await factory.load();
      const world = factory.world();
      const txId = await world.make('transactions');
      expect(txId).toBeTruthy();
      await expect(
        runtime.query(
          `UPDATE transactions SET created_at = now() WHERE id = $1`,
          [txId],
        ),
      ).rejects.toThrow(/append-only/);
      await expect(
        runtime.query(`DELETE FROM transactions WHERE id = $1`, [txId]),
      ).rejects.toThrow(/append-only/);
    },
  );

  guard(
    'every start-up bootstrap runs DDL-free and installs nothing, yet every guard verifies',
    async () => {
      const before: Array<{ n: number }> = await owner.query(
        `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'`,
      );
      const registry = new SchemaGuardRegistry(runtime);
      const { kb, memory } = await bootAll(runtime, registry);

      expect(registry.failures()).toEqual([]);
      expect(registry.summary()).toMatchObject({
        status: 'ok',
        requiredFailed: 0,
      });
      expect(kb.isAvailable()).toBe(true);
      expect(memory.isAvailable()).toBe(true);
      const after: Array<{ n: number }> = await owner.query(
        `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'`,
      );
      expect(after[0].n).toBe(before[0].n);
    },
    120_000,
  );

  guard(
    'a table a later migration creates is usable at once — still without TRUNCATE',
    async () => {
      await owner.query(
        `CREATE TABLE zz_runtime_future (id int PRIMARY KEY, v text)`,
      );
      try {
        await runtime.query(`INSERT INTO zz_runtime_future VALUES (1, 'a')`);
        await runtime.query(
          `UPDATE zz_runtime_future SET v = 'b' WHERE id = 1`,
        );
        expect(await runtime.query(`SELECT v FROM zz_runtime_future`)).toEqual([
          { v: 'b' },
        ]);
        await expect(
          runtime.query(`TRUNCATE zz_runtime_future`),
        ).rejects.toThrow(DENIED);
      } finally {
        await owner.query(`DROP TABLE zz_runtime_future`);
      }
    },
  );
});

describe('SIA-10 runtime role — unauthorized operations fail', () => {
  const refused: Array<[string, string]> = [
    ['CREATE TABLE', `CREATE TABLE zz_evil (id int)`],
    ['CREATE INDEX', `CREATE INDEX zz_evil_idx ON users (email)`],
    ['CREATE SCHEMA', `CREATE SCHEMA zz_evil`],
    ['CREATE EXTENSION', `CREATE EXTENSION IF NOT EXISTS hstore`],
    [
      'CREATE FUNCTION',
      `CREATE FUNCTION zz_evil() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
    ],
    ['ALTER TABLE ADD COLUMN', `ALTER TABLE users ADD COLUMN zz_evil int`],
    [
      'ALTER TABLE DROP CONSTRAINT',
      `ALTER TABLE appointments DROP CONSTRAINT appointments_no_overlap`,
    ],
    ['ALTER TABLE OWNER', `ALTER TABLE users OWNER TO ${DB_RUNTIME_ROLE}`],
    ['DROP TABLE', `DROP TABLE users`],
    ['DROP INDEX', `DROP INDEX uq_txn_webhook_event`],
    ['TRUNCATE', `TRUNCATE users`],
    ['TRUNCATE the ledger', `TRUNCATE transactions`],
    [
      'DROP the ledger trigger',
      `DROP TRIGGER transactions_no_mutate ON transactions`,
    ],
    [
      'DISABLE the ledger trigger',
      `ALTER TABLE transactions DISABLE TRIGGER transactions_no_mutate`,
    ],
    [
      'DISABLE every ledger trigger',
      `ALTER TABLE transactions DISABLE TRIGGER ALL`,
    ],
    [
      'REPLACE the ledger trigger function',
      `CREATE OR REPLACE FUNCTION trg_transactions_immutable() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$`,
    ],
    [
      'DROP the ledger trigger function',
      `DROP FUNCTION trg_transactions_immutable() CASCADE`,
    ],
    [
      'bypass triggers with session_replication_role',
      `SET session_replication_role = replica`,
    ],
    ['create a role', `CREATE ROLE zz_evil LOGIN`],
    ['escalate itself', `ALTER ROLE ${DB_RUNTIME_ROLE} SUPERUSER`],
    ['grant itself BYPASSRLS', `ALTER ROLE ${DB_RUNTIME_ROLE} BYPASSRLS`],
    ['join the owner role', `GRANT ${OWNER_ROLE} TO ${DB_RUNTIME_ROLE}`],
    ['rewrite migration history', `DELETE FROM migrations`],
    ['comment on a table', `COMMENT ON TABLE users IS 'x'`],
  ];

  for (const [what, sql] of refused) {
    guard(`refuses: ${what}`, async () => {
      await expect(runtime.query(sql)).rejects.toThrow(DENIED);
    });
  }

  guard('refuses to switch any finance guard trigger', async () => {
    for (const { table, trigger } of FINANCE_GUARD_TRIGGERS) {
      await expect(
        runtime.query(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`),
      ).rejects.toThrow(DENIED);
      await expect(
        runtime.query(`DROP TRIGGER "${trigger}" ON "${table}"`),
      ).rejects.toThrow(DENIED);
    }
  });

  guard('a GRANT it has no right to give changes nothing', async () => {
    // PostgreSQL answers a GRANT without grant option with a WARNING, not an error: prove the effect.
    await runtime
      .query(`GRANT SELECT ON users TO PUBLIC`)
      .catch(() => undefined);
    const [r] = await owner.query(
      `SELECT has_table_privilege('public', 'users', 'SELECT') AS ok`,
    );
    expect(r.ok).toBe(false);
  });

  guard(
    'the operator-only finance guard switch refuses the runtime role before changing anything',
    async () => {
      const qr = runtime.createQueryRunner();
      await qr.connect();
      const fn = jest.fn();
      try {
        await qr.startTransaction();
        await expect(withFinanceGuardsOff(qr, fn)).rejects.toThrow(
          /schema-owner \(migration\) database URL/,
        );
        await qr.rollbackTransaction();
      } finally {
        await qr.release();
      }
      expect(fn).not.toHaveBeenCalled();
    },
  );

  guard(
    'every trigger and constraint the migrations created is still in place and enabled',
    async () => {
      const disabled = await owner.query(
        `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'D'`,
      );
      expect(disabled).toEqual([]);
      const [{ n }] = await owner.query(
        `SELECT count(*)::int AS n FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
        WHERE NOT g.tgisinternal AND (g.tgname, c.relname) IN (${[
          ['transactions_no_mutate', 'transactions'],
          ...FINANCE_GUARD_TRIGGERS.map((t) => [t.trigger, t.table]),
        ]
          .map(([g, c]) => `('${g}', '${c}')`)
          .join(', ')})`,
      );
      expect(n).toBe(FINANCE_GUARD_TRIGGERS.length + 1);
    },
  );
});

describe('SIA-10 runtime role — a missing guard is still reported, not recreated', () => {
  guard(
    'a disabled ledger trigger degrades readiness under the runtime role',
    async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await owner.query(
        `ALTER TABLE transactions DISABLE TRIGGER transactions_no_mutate`,
      );
      try {
        const registry = new SchemaGuardRegistry(runtime);
        await new PaymentsSchemaBootstrap(
          runtime,
          registry,
        ).onApplicationBootstrap();
        expect(registry.failures().map((f) => f.label)).toEqual([
          'transactions immutability trigger',
        ]);
        expect(registry.summary().status).toBe('degraded');
      } finally {
        await owner.query(
          `ALTER TABLE transactions ENABLE TRIGGER transactions_no_mutate`,
        );
        jest.restoreAllMocks();
      }
    },
  );

  guard(
    'a dropped performance index is reported (warning) and NOT recreated by the runtime role',
    async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await owner.query(`DROP INDEX idx_txn_payment`);
      try {
        const registry = new SchemaGuardRegistry(runtime);
        await new PaymentsSchemaBootstrap(
          runtime,
          registry,
        ).onApplicationBootstrap();
        expect(registry.failures()).toEqual([]); // optional: latency, not correctness
        const [{ present }] = await owner.query(
          `SELECT to_regclass('public.idx_txn_payment') IS NOT NULL AS present`,
        );
        expect(present).toBe(false);
      } finally {
        await owner.query(
          `CREATE INDEX IF NOT EXISTS idx_txn_payment ON transactions ("paymentId", created_at)`,
        );
        jest.restoreAllMocks();
      }
    },
  );
});
