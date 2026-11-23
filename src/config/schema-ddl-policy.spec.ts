import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import { AiToolCallsBootstrap } from '../modules/ai/tools/ai-tool-calls.bootstrap';
import { AnalyticsSchemaBootstrap } from '../modules/analytics/analytics-schema.bootstrap';
import { BillingUpgradeBootstrap } from '../modules/billing-upgrades/billing-upgrade.bootstrap';
import { ConversationsSchemaBootstrap } from '../modules/conversations/conversations-schema.bootstrap';
import { PaymentsSchemaBootstrap } from '../modules/payments/payments-schema.bootstrap';
import { PlatformBillingBootstrap } from '../modules/subscription-billing/platform-billing.bootstrap';
import { PgVectorBootstrapService } from '../modules/ai/rag/pgvector-bootstrap.service';
import { AiMemoryVectorService } from '../modules/ai-memory/ai-memory-vector.service';
import {
  assertCanSwitchGuardTriggers,
  ddlCatalogProbe,
  ensureOrVerifyDdl,
  resolveSchemaDdlMode,
} from './schema-ddl-policy';
import { SchemaGuardRegistry } from './schema-guard.registry';

/**
 * SIA-10. Under the non-owner runtime role the start-up bootstraps must issue NO DDL
 * and must still report a missing integrity guard. These tests run every real
 * bootstrap against a recording fake connection, so a new bootstrap statement whose
 * shape has no catalog probe fails here instead of silently degrading readiness in
 * production.
 */

const DDL = /^\s*(CREATE|ALTER|DROP|DO|GRANT|REVOKE|TRUNCATE|COMMENT)\b/i;
const MODE_PROBE = 'pg_has_role(current_user, n.nspowner';

interface Fake {
  ds: DataSource;
  sql: string[];
}

/** owns: what the mode probe answers; present(sql): what each catalog probe answers. */
function fakeConnection(
  owns: boolean,
  present: (probeParams: unknown[]) => boolean = () => true,
): Fake {
  const sql: string[] = [];
  const query = async (text: string, params: unknown[] = []) => {
    sql.push(text);
    if (text.includes(MODE_PROBE)) return [{ owns }];
    if (/\bAS ok\b/.test(text)) return [{ ok: present(params) }];
    if (/\bAS excess\b/.test(text)) return [{ excess: 0 }];
    return [];
  };
  const ds = {
    query,
    createQueryRunner: () => ({
      connect: async () => undefined,
      release: async () => undefined,
      query,
    }),
  } as unknown as DataSource;
  return { ds, sql };
}

const config = {
  get: (key: string, fallback?: unknown) =>
    key === 'AI_PGVECTOR_ENABLED' ? 'true' : fallback,
} as unknown as ConfigService;

async function bootAll(ds: DataSource, registry: SchemaGuardRegistry) {
  await new AiToolCallsBootstrap(ds, registry).onApplicationBootstrap();
  await new AnalyticsSchemaBootstrap(ds, registry).onApplicationBootstrap();
  await new BillingUpgradeBootstrap(ds, registry).onApplicationBootstrap();
  await new ConversationsSchemaBootstrap(ds, registry).onApplicationBootstrap();
  await new PaymentsSchemaBootstrap(ds, registry).onApplicationBootstrap();
  await new PlatformBillingBootstrap(ds, registry).onApplicationBootstrap();
  const kb = new PgVectorBootstrapService(ds, config);
  await kb.onApplicationBootstrap();
  const memory = new AiMemoryVectorService(ds, config);
  await memory.onApplicationBootstrap();
  return { kb, memory };
}

describe('schema DDL policy (SIA-10)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('resolveSchemaDdlMode', () => {
    it('is owner when the role owns the schema, runtime when it does not', async () => {
      expect(await resolveSchemaDdlMode(fakeConnection(true).ds)).toBe('owner');
      expect(await resolveSchemaDdlMode(fakeConnection(false).ds)).toBe(
        'runtime',
      );
    });

    it('keeps the legacy behaviour (owner) when the probe itself fails', async () => {
      const ds = {
        query: async () => {
          throw new Error('connection refused');
        },
      };
      expect(await resolveSchemaDdlMode(ds)).toBe('owner');
    });

    it('asks the database once per connection', async () => {
      const fake = fakeConnection(false);
      await resolveSchemaDdlMode(fake.ds);
      await resolveSchemaDdlMode(fake.ds);
      expect(fake.sql.filter((s) => s.includes(MODE_PROBE))).toHaveLength(1);
    });
  });

  describe('every bootstrap statement has a catalog probe', () => {
    it('as the owner, all bootstrap DDL is still executed and each statement maps to a probe', async () => {
      const fake = fakeConnection(true);
      const registry = new SchemaGuardRegistry(fake.ds);
      const ensure = jest.spyOn(registry, 'ensure');

      await bootAll(fake.ds, registry);

      const ddl = fake.sql.filter((s) => DDL.test(s));
      expect(ddl.length).toBeGreaterThanOrEqual(50);
      const unmapped = ddl.filter((s) => ddlCatalogProbe(s) === null);
      expect(unmapped).toEqual([]);
      // Every registry call carries its SQL, so none can bypass the runtime path.
      expect(ensure.mock.calls.filter(([o]) => o.sql === undefined)).toEqual(
        [],
      );
      expect(registry.failures()).toEqual([]);
    });

    it('maps the ledger trigger to an ENABLED-trigger check, not a name check', () => {
      const probe = ddlCatalogProbe(`
        DO $do$ BEGIN
          DROP TRIGGER IF EXISTS transactions_no_mutate ON transactions;
          CREATE TRIGGER transactions_no_mutate BEFORE UPDATE OR DELETE ON transactions
          FOR EACH ROW EXECUTE FUNCTION trg_transactions_immutable();
        END $do$;`);
      expect(probe?.params).toEqual(['transactions_no_mutate', 'transactions']);
      expect(probe?.sql).toContain(`tgenabled <> 'D'`);
    });

    it('keeps quoted identifiers case-sensitive and folds bare ones', () => {
      expect(
        ddlCatalogProbe(
          `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_Mixed" ON "billing_upgrade_requests" ("tenantId")`,
        )?.params,
      ).toEqual(['UQ_Mixed', 'billing_upgrade_requests']);
      expect(
        ddlCatalogProbe(`CREATE INDEX IF NOT EXISTS Idx_A ON Payments (x)`)
          ?.params,
      ).toEqual(['idx_a', 'payments']);
    });

    it('checks every column of a multi-column ADD COLUMN statement', () => {
      const probe = ddlCatalogProbe(
        `ALTER TABLE t ADD COLUMN IF NOT EXISTS a numeric(10,2), ADD COLUMN IF NOT EXISTS "B" text`,
      );
      expect(probe?.params).toEqual(['t', ['a', 'B'], 2]);
    });

    it('refuses to guess for a statement it does not understand', () => {
      expect(ddlCatalogProbe(`ALTER TABLE t DROP COLUMN x`)).toBeNull();
      expect(
        ddlCatalogProbe(
          `ALTER TABLE t ADD COLUMN IF NOT EXISTS a int, DROP COLUMN b`,
        ),
      ).toBeNull();
      expect(ddlCatalogProbe(`CREATE TABLE t (id int)`)).toBeNull();
    });
  });

  describe('as the runtime role', () => {
    it('issues no DDL at all, and every guard is verified from the catalog', async () => {
      const fake = fakeConnection(false);
      const registry = new SchemaGuardRegistry(fake.ds);

      const { kb, memory } = await bootAll(fake.ds, registry);

      expect(fake.sql.filter((s) => DDL.test(s))).toEqual([]);
      expect(registry.failures()).toEqual([]);
      expect(registry.summary().status).toBe('ok');
      expect(registry.summary().requiredChecked).toBeGreaterThan(15);
      expect(kb.isAvailable()).toBe(true);
      expect(memory.isAvailable()).toBe(true);
    });

    it('reports a missing required guard exactly like a failed CREATE did (degraded readiness)', async () => {
      const fake = fakeConnection(false, (p) => p[0] !== 'uq_refund_idem');
      const registry = new SchemaGuardRegistry(fake.ds);

      await bootAll(fake.ds, registry);

      expect(registry.failures().map((f) => f.label)).toEqual([
        'refund idempotency unique',
      ]);
      expect(registry.failures()[0].detail).toContain('migrate task');
      expect(registry.summary().status).toBe('degraded');
      expect(fake.sql.filter((s) => DDL.test(s))).toEqual([]);
    });

    it('reports a DISABLED ledger trigger as a failed guard', async () => {
      const fake = fakeConnection(
        false,
        (p) => p[0] !== 'transactions_no_mutate',
      );
      const registry = new SchemaGuardRegistry(fake.ds);
      await bootAll(fake.ds, registry);
      expect(registry.failures().map((f) => f.label)).toEqual([
        'transactions immutability trigger',
      ]);
    });

    it('marks pgvector unavailable (keyword fallback) when its table is absent, without DDL', async () => {
      const fake = fakeConnection(false, (p) => p[0] !== 'ai_kb_embeddings');
      const { kb, memory } = await bootAll(
        fake.ds,
        new SchemaGuardRegistry(fake.ds),
      );
      expect(kb.isAvailable()).toBe(false);
      expect(memory.isAvailable()).toBe(true);
      expect(fake.sql.filter((s) => DDL.test(s))).toEqual([]);
    });

    it('ensureOrVerifyDdl names every absent object', async () => {
      const fake = fakeConnection(false, () => false);
      await expect(
        ensureOrVerifyDdl(fake.ds, [
          'CREATE EXTENSION IF NOT EXISTS vector',
          'CREATE TABLE IF NOT EXISTS x (id int)',
        ]),
      ).rejects.toThrow(/extension vector; table x/);
    });
  });

  describe('assertCanSwitchGuardTriggers', () => {
    it('passes for the owner and refuses, naming the tables, for anyone else', async () => {
      const owner = { query: jest.fn().mockResolvedValue([]) };
      await expect(
        assertCanSwitchGuardTriggers(owner, ['transactions']),
      ).resolves.toBeUndefined();

      const runtime = {
        query: jest.fn().mockResolvedValue([{ name: 'transactions' }]),
      };
      await expect(
        assertCanSwitchGuardTriggers(runtime, ['transactions']),
      ).rejects.toThrow(/does not own "transactions".*Nothing was changed/);
    });

    it('does not query for an empty table list', async () => {
      const db = { query: jest.fn() };
      await assertCanSwitchGuardTriggers(db, []);
      expect(db.query).not.toHaveBeenCalled();
    });
  });
});
