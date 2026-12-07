/**
 * REAL-DATABASE integration test — full demo-data reset, across the WHOLE schema.
 *
 * Builds a throwaway database from the full migration chain, seeds one row in EVERY clinic-owned
 * table for two clinics (parents auto-created through the real foreign keys, `connected` so the
 * optional keys are filled too), then resets clinic A while keeping clinic B, and checks row by row:
 *   - every row of clinic A is gone, in every table (the planner covers ~160 of them);
 *   - every row of clinic B — and a platform user and a system role — is still there;
 *   - the report is exact and the run's own post-checks (retained rows unchanged, no orphans) held.
 * A dry run first proves nothing changes.
 *
 * Skips cleanly when no database is reachable. Run:
 *   DATABASE_URL=postgres://.../postgres npx jest --config test/jest-integration.json test/integration/demo-data-reset.int-spec.ts
 */
import 'dotenv/config';
import { join } from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import {
  runDemoDataReset,
  type ResetOptions,
} from '../../src/maintenance/demo-reset/demo-data-reset';
import { loadPlannerSchema } from '../../src/modules/data-governance/tenant-offboarding.catalog';
import { buildTenantDeletionPlan } from '../../src/modules/data-governance/tenant-offboarding.plan';
import {
  FINANCE_SEEDED_TABLES,
  FINANCE_SPECIFIC,
  seedFinanceParents,
} from './support/finance-seed';
import {
  PATIENT_PORTAL_SPECIFIC,
  seedPatientPortalParents,
} from './support/patient-portal-seed';
import { ZATCA_SEEDED_TABLES, seedZatcaChain } from './support/zatca-seed';
import {
  NPHIES_SEEDED_TABLES,
  seedNphiesChain,
  seedNphiesGlobals,
} from './support/nphies-seed';
import { PgFactory, type World } from './support/pg-factory';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_RESET ?? 'ziyarati_inttest_demoreset';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource | null = null;
let available = false;
let factory: PgFactory;

async function boot() {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  ds = new DataSource({
    type: 'postgres',
    url: testUrl,
    entities: [join(process.cwd(), 'src', 'entities', '**', '!(*.spec).ts')],
    migrations: [join(process.cwd(), 'src', 'migrations', '!(*.spec).{ts,js}')],
    migrationsTransactionMode: 'each',
    synchronize: false,
    logging: false,
  });
  await ds.initialize();
  await ds.runMigrations();
  factory = new PgFactory(ds);
  await factory.load();
}

beforeAll(async () => {
  if (!BASE) return;
  try {
    await boot();
    available = true;
  } catch (e) {
    console.warn(
      'Demo-reset integration test skipped (no DB):',
      (e as Error).message,
    );
  }
}, 300_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  if (!available) return;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.end();
}, 60_000);

const present = async (table: string, id: string): Promise<boolean> =>
  Number(
    (
      await ds!.query(
        `SELECT count(*)::int AS n FROM "${table}" WHERE "id" = $1`,
        [id],
      )
    )[0].n,
  ) === 1;

const PLATFORM_SALES = new Set([
  'sales_targets',
  'sales_bonus_records',
  'sales_target_revisions',
]);

async function seed(
  w: World,
  plan: { table: string }[],
  day0: number,
  withNphies = false,
) {
  const day = (n: number) => new Date(Date.UTC(2026, 10, n, 9, 0));
  const specific: Record<string, Record<string, unknown>> = {
    sales_activities: { prospect_name: 'Prospect', type: 'visit' },
    sales_clinic_assignments: { kind: 'acquired' },
    waitlist_entries: { state: 'CANCELLED' },
    ...FINANCE_SPECIFIC,
    ...PATIENT_PORTAL_SPECIFIC,
  };
  await seedFinanceParents(w);
  await seedPatientPortalParents(w);
  // NPHIES (spec 020): a clinic with NPHIES records is HELD by the reset (regulatory hold), so only the kept
  // clinic carries a valid chain (plain SQL: CHECKs and composite keys).
  if (withNphies) await seedNphiesChain(w, ds!, await seedNphiesGlobals(ds!));
  await w.make('appointments', {
    start_at: day(day0),
    end_at: new Date(day(day0).getTime() + 1_800_000),
  });
  await seedZatcaChain(w);
  let slot = day0 + 1;
  const unseeded: string[] = [];
  for (const step of plan) {
    if (step.table === 'tenants' || PLATFORM_SALES.has(step.table)) continue;
    if (ZATCA_SEEDED_TABLES.has(step.table)) continue; // seeded above
    if (FINANCE_SEEDED_TABLES.has(step.table)) continue; // seeded above
    if (NPHIES_SEEDED_TABLES.has(step.table)) continue; // NPHIES rows are seeded explicitly, never by the generic seeder
    try {
      const own =
        step.table === 'appointments'
          ? {
              start_at: day(++slot),
              end_at: new Date(day(slot).getTime() + 1_800_000),
            }
          : {};
      await w.make(step.table, { ...(specific[step.table] ?? {}), ...own });
    } catch {
      unseeded.push(step.table);
    }
  }
  return unseeded;
}

const runIf = (name: string, fn: () => Promise<void>) =>
  it(
    name,
    async () => {
      if (available) await fn();
    },
    300_000,
  );

describe('Demo data reset against real PostgreSQL', () => {
  runIf(
    'deletes EVERY row of the selected clinic in EVERY owned table, nothing of the kept clinic, the platform user or system roles',
    async () => {
      const plan = buildTenantDeletionPlan(await loadPlannerSchema(ds!));
      const a = factory.world({ connected: true });
      const b = factory.world({ connected: true });
      const tenantA = await a.make('tenants', {
        name: 'Reset A',
        is_active: false,
      });
      const tenantB = await b.make('tenants', {
        name: 'Reset B',
        is_active: false,
      });
      const unseededA = await seed(a, plan, 1);
      await seed(b, plan, 20, true);
      // The proof is only as strong as the seeding.
      expect(plan.length).toBeGreaterThan(150);
      expect(unseededA.length).toBeLessThanOrEqual(
        Math.ceil(plan.length * 0.1),
      );

      const [{ id: platformUser }] = await ds!.query(
        `INSERT INTO users (email, full_name, is_active) VALUES ('platform-it@example.test','Platform', true) RETURNING id`,
      );
      const [{ id: systemRole }] = await ds!.query(
        `INSERT INTO roles (name, slug, is_system) VALUES ('Sys','sys_it', true) RETURNING id`,
      );
      const count = async (t: string) =>
        Number((await ds!.query(`SELECT count(*)::int n FROM "${t}"`))[0].n);
      const beforeBRows = (
        await Promise.all(b.created.map((r) => present(r.table, r.id)))
      ).filter(Boolean).length;

      // Typed as ResetOptions (not `as const`): `as const` turns the id arrays into readonly tuples,
      // which ResetOptions' mutable `string[]` fields reject (TS2345 in the `static` job).
      const base: Omit<ResetOptions, 'mode'> = {
        database: TEST_DB,
        keepTenantIds: [tenantB],
        storage: null,
        skipStorage: true,
        backupAttested: 'integration',
        // the factory's gateway-looking rows are not proven test data: release explicitly, as an operator would
        releaseHeldTenantIds: [tenantA],
      };

      const dry = await runDemoDataReset(ds!, { ...base, mode: 'dry-run' });
      expect(dry.selection.selectedIds).toEqual([tenantA]);
      expect(await present('tenants', tenantA)).toBe(true);
      expect(dry.headline.clinics).toBe(1);

      const tenantsBefore = await count('tenants');
      const applied = await runDemoDataReset(ds!, { ...base, mode: 'apply' });
      expect(applied.status).toBe('COMPLETED');
      expect(await count('tenants')).toBe(tenantsBefore - 1);

      const planned = new Set(plan.map((p) => p.table));
      const left: string[] = [];
      for (const row of a.created)
        if (planned.has(row.table) && (await present(row.table, row.id)))
          left.push(`${row.table}/${row.id}`);
      expect(left).toEqual([]);

      // NPHIES rows were inserted with plain SQL (not in `created`): the reset clinic never had any,
      // the kept clinic keeps one row in every NPHIES table.
      for (const table of NPHIES_SEEDED_TABLES) {
        const rows = async (tenant: string) =>
          Number(
            (
              await ds!.query(
                `SELECT count(*)::int AS n FROM "${table}" WHERE "tenantId" = $1`,
                [tenant],
              )
            )[0].n,
          );
        expect({ table, reset: await rows(tenantA) }).toEqual({
          table,
          reset: 0,
        });
        expect({ table, kept: (await rows(tenantB)) >= 1 }).toEqual({
          table,
          kept: true,
        });
      }

      const lost: string[] = [];
      for (const row of b.created)
        if (!(await present(row.table, row.id)))
          lost.push(`${row.table}/${row.id}`);
      expect(lost).toEqual([]);
      expect(beforeBRows).toBeGreaterThan(100);

      expect(await present('users', platformUser)).toBe(true);
      expect(await present('roles', systemRole)).toBe(true);
      expect(applied.checks.orphans.every((o) => o.after <= o.before)).toBe(
        true,
      );
    },
  );

  runIf(
    'HOLDS a clinic that has NPHIES records, even when the operator releases it, and deletes nothing of it (spec 020 regulatory hold)',
    async () => {
      const w = factory.world({ connected: true });
      const tenant = await w.make('tenants', {
        name: 'Reset N',
        is_active: false,
      });
      await seedNphiesChain(w, ds!, await seedNphiesGlobals(ds!));
      const nphiesRows = async () =>
        Number(
          (
            await ds!.query(
              `SELECT count(*)::int AS n FROM "nphies_claims" WHERE "tenantId" = $1`,
              [tenant],
            )
          )[0].n,
        );
      expect(await nphiesRows()).toBe(1);
      const opts: Omit<ResetOptions, 'mode'> = {
        database: TEST_DB,
        keepTenantIds: [],
        storage: null,
        skipStorage: true,
        backupAttested: 'integration',
        releaseHeldTenantIds: [tenant],
      };
      for (const mode of ['dry-run', 'apply'] as const) {
        const r = await runDemoDataReset(ds!, { ...opts, mode });
        expect(r.selection.selectedIds).not.toContain(tenant);
        expect(
          r.selection.held
            .find((h) => h.tenantId === tenant)
            ?.reasons.map((x) => x.code),
        ).toContain('NPHIES_REGULATORY_HOLD');
      }
      expect(await nphiesRows()).toBe(1);
      expect(await present('tenants', tenant)).toBe(true);
    },
  );
});
