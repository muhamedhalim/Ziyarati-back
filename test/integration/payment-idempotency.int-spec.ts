/**
 * T-07 (database indexing audit) — payment idempotency is unique PER CLINIC, proven against
 * real Postgres on a throwaway database built from the migration chain (dropped afterwards;
 * isolated from every other spec, so its commits cannot disturb global-count checks elsewhere).
 *
 * Contract (migration PaymentsTenantScopedIdempotency1730191900000):
 *  - clinic A and clinic B may both use key `payment-123`;
 *  - clinic A cannot store a second payment under its own key (23505 on
 *    UQ_payments_tenant_idempotency_key), including when two connections race;
 *  - the replay lookup PaymentService / invoice-collection use (tenant + key) never
 *    returns the other clinic's payment;
 *  - payments without a key are unconstrained.
 * PaymentService's replay-on-23505 path itself is unit-tested in payment.service.spec.ts.
 *
 * Run: DATABASE_URL=postgres://... npx jest --config test/jest-integration.json test/integration/payment-idempotency.int-spec.ts
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { infraUnavailable } from '../utils/require-infra';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_PAYMENT_IDEM ??
  'ziyarati_inttest_payment_idem';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource;
let available = false;
const tenantA = randomUUID();
const tenantB = randomUUID();
const KEY = 'payment-123';

beforeAll(async () => {
  if (!BASE) {
    infraUnavailable('A Postgres (DATABASE_URL)');
    return;
  }
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  ds = new DataSource({
    type: 'postgres',
    url: testUrl,
    migrations: [join(process.cwd(), 'src', 'migrations', '!(*.spec).{ts,js}')],
    migrationsTransactionMode: 'each',
    synchronize: false,
    logging: false,
    extra: { max: 4 },
  });
  await ds.initialize();
  await ds.runMigrations();
  for (const [id, tag] of [
    [tenantA, 'a'],
    [tenantB, 'b'],
  ]) {
    await ds.query(
      `INSERT INTO tenants (id, name, slug, contact_email) VALUES ($1, $2, $3, $4)`,
      [id, `T07 ${tag}`, `t07-${tag}`, `t07-${tag}@example.test`],
    );
  }
  available = true;
}, 300_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  if (!BASE) return;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect().catch(() => undefined);
  await admin
    .query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`)
    .catch(() => undefined);
  await admin.end().catch(() => undefined);
}, 60_000);

const insert = (
  tenantId: string,
  key: string | null,
  q: { query: DataSource['query'] } = ds,
) =>
  q.query(
    `INSERT INTO payments ("tenantId", amount, currency, status, idempotency_key)
     VALUES ($1, 100, 'SAR', 'PENDING', $2) RETURNING id`,
    [tenantId, key],
  ) as Promise<Array<{ id: string }>>;

const outcome = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return `${(e as { code?: string }).code}:${(e as { constraint?: string }).constraint ?? ''}`;
  }
};

const runIf = (name: string, fn: () => Promise<void>) =>
  it(name, async () => {
    if (!available) return;
    await fn();
  });

describe('payments idempotency key is tenant-scoped (T-07)', () => {
  runIf(
    'the schema has the tenant-scoped unique and no global unique on idempotency_key',
    async () => {
      const rows: Array<{ name: string; def: string }> = await ds.query(
        `SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS def
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = 'payments'::regclass AND i.indisunique
          AND pg_get_indexdef(i.indexrelid) LIKE '%idempotency_key%'`,
      );
      expect(rows.map((r) => r.name)).toEqual([
        'UQ_payments_tenant_idempotency_key',
      ]);
      expect(rows[0].def).toContain(
        '("tenantId", idempotency_key) WHERE (idempotency_key IS NOT NULL)',
      );
    },
  );

  runIf('clinic A and clinic B can both use the same key', async () => {
    expect(await outcome(insert(tenantA, KEY))).toBe('ok');
    expect(await outcome(insert(tenantB, KEY))).toBe('ok');
  });

  runIf(
    'clinic A cannot create a second payment with its own key',
    async () => {
      expect(await outcome(insert(tenantA, KEY))).toBe(
        '23505:UQ_payments_tenant_idempotency_key',
      );
    },
  );

  runIf(
    'two concurrent requests from one clinic with one key: exactly one row is stored',
    async () => {
      const key = 'race-1';
      const qa = ds.createQueryRunner();
      const qb = ds.createQueryRunner();
      await qa.connect();
      await qb.connect();
      try {
        await qa.startTransaction();
        await qb.startTransaction();
        await insert(tenantA, key, qa);
        // B's insert waits on A's uncommitted unique entry; once A commits, B fails with 23505.
        const second = outcome(insert(tenantA, key, qb));
        await qa.commitTransaction();
        expect(await second).toBe('23505:UQ_payments_tenant_idempotency_key');
        await qb.rollbackTransaction();
      } finally {
        await qa.release();
        await qb.release();
      }
      const [{ n }] = await ds.query(
        `SELECT count(*)::int AS n FROM payments WHERE "tenantId" = $1 AND idempotency_key = $2`,
        [tenantA, key],
      );
      expect(n).toBe(1);
    },
  );

  runIf(
    'the replay lookup is tenant-scoped: each clinic gets only its own payment',
    async () => {
      const lookup = (tenantId: string) =>
        ds.query(
          `SELECT "tenantId" FROM payments WHERE "tenantId" = $1 AND idempotency_key = $2`,
          [tenantId, KEY],
        );
      expect(await lookup(tenantA)).toEqual([{ tenantId: tenantA }]);
      expect(await lookup(tenantB)).toEqual([{ tenantId: tenantB }]);
    },
  );

  runIf('payments without a key are never constrained', async () => {
    expect(await outcome(insert(tenantA, null))).toBe('ok');
    expect(await outcome(insert(tenantA, null))).toBe('ok');
  });
});
