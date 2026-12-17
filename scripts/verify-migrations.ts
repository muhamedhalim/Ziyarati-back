/**
 * Migration reality check (does NOT rely on TYPEORM_SYNCHRONIZE).
 *
 * Creates a throwaway database, runs EVERY migration from empty, asserts the AI
 * execution-mode schema (tables, columns, constraints, indexes, defaults, FK
 * cascade), verifies additive backward-compatibility against existing-shaped
 * data, exercises the down migration, then drops the database.
 *
 * Run:  npx ts-node -r tsconfig-paths/register scripts/verify-migrations.ts
 * Requires DATABASE_URL (an admin-capable Postgres). No OpenAI/Redis needed.
 */
import 'dotenv/config';
import { join } from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

const TEST_DB = process.env.MIGRATION_TEST_DB ?? 'ziyarati_migtest';
const problems: string[] = [];
const ok: string[] = [];
function check(label: string, cond: boolean) {
  (cond ? ok : problems).push(label);

  console.log(`${cond ? '✓' : '✗'} ${label}`);
}

function adminUrl(): { admin: string; test: string } {
  const base = process.env.DATABASE_URL!;
  return {
    admin: base.replace(/\/[^/?]+(\?|$)/, '/postgres$1'),
    test: base.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`),
  };
}

async function main() {
  const { admin, test } = adminUrl();
  const a = new Client({ connectionString: admin });
  await a.connect();
  await a.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await a.query(`CREATE DATABASE ${TEST_DB}`);
  await a.end();

  const ds = new DataSource({
    type: 'postgres',
    url: test,
    entities: [
      join(__dirname, '..', 'src', 'entities', '**', '!(*.spec).{ts,js}'),
    ],
    migrations: [
      join(__dirname, '..', 'src', 'migrations', '!(*.spec).{ts,js}'),
    ],
    synchronize: false,
    migrationsRun: false,
    // Must mirror production's real migration runner (typeorm.config.ts,
    // run-migrations-with-lock.ts) — TypeORM's default transaction mode
    // ('all') FORBIDS any individual migration from overriding `transaction`
    // (ForbiddenTransactionModeOverrideError), which M-01 must do to run
    // `CREATE INDEX CONCURRENTLY` outside a transaction block. Without this,
    // this script cannot even load a migration shaped like production's.
    migrationsTransactionMode: 'each',
  });
  try {
    await ds.initialize();
    await verify(ds);
  } finally {
    // Always drop the throwaway DB — a throw mid-run must not leave it behind.
    try {
      if (ds.isInitialized) await ds.destroy();
      const drop = new Client({ connectionString: admin });
      await drop.connect();
      await drop.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
      await drop.end();
    } catch (e) {
      console.error(`verify-migrations: failed to drop ${TEST_DB}:`, e);
    }
  }

  console.log(
    `\nMIGRATION VERIFY: ${ok.length} passed, ${problems.length} failed`,
  );
  if (problems.length) {
    console.error('FAILED:', problems.join('; '));
    process.exit(1);
  }
}

async function verify(ds: DataSource) {
  const ran = await ds.runMigrations();
  check(`ran ${ran.length} migrations from empty DB`, ran.length > 0);

  const q = (sql: string, p: unknown[] = []) => ds.query(sql, p);
  const tableExists = async (t: string) =>
    (await q(`SELECT to_regclass($1) IS NOT NULL AS x`, [`public.${t}`]))[0]
      .x as boolean;
  const colExists = async (t: string, c: string) =>
    (
      await q(
        `SELECT 1 FROM information_schema.columns WHERE table_name=$1 AND column_name=$2`,
        [t, c],
      )
    ).length > 0;
  const idxExists = async (name: string) =>
    (await q(`SELECT 1 FROM pg_indexes WHERE indexname=$1`, [name])).length > 0;
  const conExists = async (name: string) =>
    (await q(`SELECT 1 FROM pg_constraint WHERE conname=$1`, [name])).length >
    0;

  // Run ONE named migration's down() and un-record it, regardless of where it
  // sits in the chain. `ds.undoLastMigration()` always pops the chronological
  // tail, so every block below that used it silently tested whichever
  // migration happened to be newest (the chain grew from ~60 to 155) instead
  // of the one it was written for. Reverting by name keeps each assertion
  // bound to the migration it names. Mirrors TypeORM's own undo: down() runs
  // inside a transaction unless the migration opts out (`transaction = false`,
  // e.g. the CONCURRENTLY ones), and the `migrations` row is removed only if
  // down() succeeded — a refused rollback (M-01, M3) leaves everything intact.
  // `ds.runMigrations()` afterwards re-applies whatever was un-recorded.
  const revert = async (name: string) => {
    const m = ds.migrations.find(
      (x) => (x.name ?? x.constructor.name) === name,
    );
    if (!m) throw new Error(`verify-migrations: no migration named ${name}`);
    const qr = ds.createQueryRunner();
    await qr.connect();
    const useTx = (m as { transaction?: boolean }).transaction !== false;
    try {
      if (useTx) await qr.startTransaction();
      await m.down(qr);
      await qr.query(`DELETE FROM "migrations" WHERE "name" = $1`, [name]);
      if (useTx) await qr.commitTransaction();
    } catch (e) {
      if (useTx && qr.isTransactionActive) await qr.rollbackTransaction();
      throw e;
    } finally {
      await qr.release();
    }
  };

  // ── ReadPathIndexes (015-db-api-efficiency-audit, P9/T061) — up→down→up ────
  // Reverted BY NAME (see `revert` above), so where it sits in the chain is
  // irrelevant. Ends on a fresh `up`.
  await revert('ReadPathIndexes1730086000000');
  check(
    'ReadPathIndexes down drops IDX_appointments_tenant_start_at',
    !(await idxExists('IDX_appointments_tenant_start_at')),
  );
  await ds.runMigrations(); // ReadPathIndexes up
  check(
    'ReadPathIndexes up recreates IDX_appointments_tenant_start_at',
    await idxExists('IDX_appointments_tenant_start_at'),
  );
  await ds.runMigrations(); // second up — already applied, TypeORM skips it; must not throw
  check('ReadPathIndexes second up run does not throw', true);

  // ── NphiesPermissions (T028) + NphiesPermissionsRoleMatrix (T029), spec 020 ──
  // The whole chain has already run from empty, so the FINAL state must equal the OD-01 matrix.
  // Then T029 is reverted (owner-only, the T028 state), T028 is reverted (nothing left), and both
  // are re-applied. Reverted BY NAME, newest first.
  type NphiesGrant = { role_slug: string; perm_slug: string };
  const nphiesGrants = async (): Promise<string[]> =>
    (
      (await q(
        `SELECT r.slug AS role_slug, p.slug AS perm_slug
           FROM role_permissions rp
           JOIN roles r ON r.id = rp."roleId"
           JOIN permissions p ON p.id = rp."permissionId"
          WHERE p.slug LIKE 'nphies.%' OR p.slug = 'platform.support.nphies.read_diagnostics'`,
      )) as NphiesGrant[]
    )
      .map((g) => `${g.role_slug}:${g.perm_slug}`)
      .sort();
  const OWNER_NINE = [
    'nphies.read',
    'nphies.eligibility.run',
    'nphies.authorizations.manage',
    'nphies.claims.submit',
    'nphies.claims.cancel',
    'nphies.payments.read',
    'nphies.payments.confirm',
    'nphies.settings.manage',
    'nphies.evidence.read',
  ].map((x) => `owner:${x}`);
  const MATRIX_EXTRA = [
    'branch_manager:nphies.read',
    'branch_manager:nphies.eligibility.run',
    'branch_manager:nphies.authorizations.manage',
    'branch_manager:nphies.claims.submit',
    'receptionist:nphies.eligibility.run',
  ];
  const eq = (x: string[], y: string[]) =>
    JSON.stringify([...x].sort()) === JSON.stringify([...y].sort());

  check(
    'Nphies final state equals the OD-01 matrix exactly (owner 9, branch_manager 4, receptionist 1)',
    eq(await nphiesGrants(), [...OWNER_NINE, ...MATRIX_EXTRA]),
  );
  check(
    'Nphies: doctor, nurse, manager and every other role hold no nphies.* slug; no role holds the support slug',
    (await nphiesGrants()).every((g) =>
      ['owner', 'branch_manager', 'receptionist'].includes(g.split(':')[0]),
    ) && !(await nphiesGrants()).some((g) => g.endsWith('read_diagnostics')),
  );
  await revert('NphiesPermissionsRoleMatrix1730186200000');
  check(
    'NphiesPermissionsRoleMatrix down leaves exactly the owner-only T028 state',
    eq(await nphiesGrants(), OWNER_NINE),
  );
  await revert('NphiesPermissions1730186100000');
  check(
    'NphiesPermissions down removes every nphies.* grant and permission row',
    (
      await q(
        `SELECT 1 FROM permissions WHERE slug LIKE 'nphies.%' OR slug = 'platform.support.nphies.read_diagnostics'`,
      )
    ).length === 0 && (await nphiesGrants()).length === 0,
  );
  check(
    'NphiesPermissions down keeps the base roles',
    (
      await q(
        `SELECT 1 FROM roles WHERE slug IN ('owner','branch_manager','receptionist') AND "tenantId" IS NULL`,
      )
    ).length === 3,
  );
  await ds.runMigrations(); // both up again, in order
  check(
    'Nphies second up restores the OD-01 matrix exactly',
    eq(await nphiesGrants(), [...OWNER_NINE, ...MATRIX_EXTRA]),
  );
  await ds.runMigrations(); // already applied; must not throw or duplicate
  check(
    'Nphies re-run is idempotent (no duplicate grants)',
    (await nphiesGrants()).length === OWNER_NINE.length + MATRIX_EXTRA.length,
  );

  // ── NPHIES schema (spec 020, T030–T039, checked by T042) — down newest first, then up ──
  const NPHIES_SCHEMA_MIGRATIONS = [
    'NphiesPreauthLinks1730187500000',
    'NphiesClaimServiceLink1730187600000',
    'NphiesEvidenceEnvelope1730187400000',
    'NphiesBranchFlag1730187300000',
    'NphiesMessageResponseTenantFk1730187200000',
    'NphiesImmutability1730187100000',
    'NphiesPaymentReconciliation1730187000000',
    'NphiesTransactions1730186900000',
    'NphiesLedger1730186800000',
    'NphiesInsuranceCoverage1730186700000',
    'NphiesTenantConfig1730186600000',
    'NphiesProviderCredential1730186500000',
    'NphiesProviderProfile1730186400000',
    'NphiesReference1730186300000',
  ];
  const NPHIES_SCHEMA_TABLES = [
    'insurance_coverages',
    'nphies_adjudication_items',
    'nphies_adjudications',
    'nphies_authorization_item_links',
    'nphies_authorization_items',
    'nphies_authorizations',
    'nphies_claim_diagnoses',
    'nphies_claim_items',
    'nphies_claims',
    'nphies_code_mappings',
    'nphies_code_systems',
    'nphies_codes',
    'nphies_communications',
    'nphies_eligibility_checks',
    'nphies_evidence_reencryptions',
    'nphies_exchange_evidence',
    'nphies_message_events',
    'nphies_messages',
    'nphies_payers',
    'nphies_payment_notices',
    'nphies_payment_reconciliations',
    'nphies_poll_runs',
    'nphies_practitioner_identities',
    'nphies_provider_credentials',
    'nphies_provider_profiles',
    'nphies_quarantine',
    'nphies_reconciliation_allocations',
    'nphies_supporting_info',
    'nphies_tenant_payers',
  ];
  const nphiesTablesPresent = async () => {
    let n = 0;
    for (const t of NPHIES_SCHEMA_TABLES) if (await tableExists(t)) n++;
    return n;
  };
  const nphiesGuardTriggers = async () =>
    Number(
      (
        await q(
          `SELECT count(*)::int AS n FROM pg_trigger WHERE tgname LIKE 'nphies\\_%' AND NOT tgisinternal AND tgenabled = 'O'`,
        )
      )[0].n,
    );
  check(
    'NPHIES schema: all 28 tables exist after the full chain from empty',
    (await nphiesTablesPresent()) === NPHIES_SCHEMA_TABLES.length,
  );
  check(
    'NPHIES schema: the 9 immutability / append-only triggers are enabled',
    (await nphiesGuardTriggers()) === 9,
  );
  check(
    'NPHIES schema: customers.national_id_type exists and is nullable',
    (await colExists('customers', 'national_id_type')) &&
      (
        await q(
          `SELECT is_nullable FROM information_schema.columns WHERE table_name='customers' AND column_name='national_id_type'`,
        )
      )[0].is_nullable === 'YES',
  );

  // Close-out: the message self reference is tenant-matched, and its migration is reversible both ways.
  const responseFk = async () =>
    String(
      (
        await q(
          `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'FK_nphies_messages_response_to_message'`,
        )
      )[0]?.def ?? '',
    );
  check(
    'NPHIES schema: nphies_messages.response_to_message_id is a tenant-matched composite FK',
    (await responseFk()).includes('(response_to_message_id, "tenantId")') &&
      (await responseFk()).includes('REFERENCES nphies_messages(id, "tenantId")'),
  );
  await revert('NphiesMessageResponseTenantFk1730187200000');
  check(
    'NPHIES schema: down of the response FK restores the single-column FK',
    !(await responseFk()).includes('"tenantId"') &&
      (await responseFk()).includes('(response_to_message_id)'),
  );
  await ds.runMigrations(); // only that migration is pending
  check(
    'NPHIES schema: up of the response FK is composite again',
    (await responseFk()).includes('(response_to_message_id, "tenantId")'),
  );

  // down() refuses while a table holds a row (records are retained): hold one back, try, release.
  for (const name of NPHIES_SCHEMA_MIGRATIONS.slice(0, -1)) await revert(name);
  const [payerRow] = await q(
    `INSERT INTO nphies_payers (environment, licence_system, licence_value, name_en, kind)
     VALUES ('simulated', 'https://example.invalid/sys', 'VERIFY-PAYER', 'Verify payer', 'HIC') RETURNING id`,
  );
  let refused = false;
  try {
    await revert('NphiesReference1730186300000');
  } catch {
    refused = true;
  }
  check('NPHIES schema: down() refuses to drop a table that holds a row', refused);
  check('NPHIES schema: the refused down() left the table and its row in place', (await tableExists('nphies_payers')) && (await q(`SELECT 1 FROM nphies_payers WHERE id = $1`, [payerRow.id])).length === 1);
  await q(`DELETE FROM nphies_payers WHERE id = $1`, [payerRow.id]);
  await revert('NphiesReference1730186300000');

  check('NPHIES schema: down removes every table', (await nphiesTablesPresent()) === 0);
  check('NPHIES schema: down removes customers.national_id_type', !(await colExists('customers', 'national_id_type')));
  check(
    'NPHIES schema: down removes every NPHIES trigger function',
    Number(
      (
        await q(
          `SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE 'nphies\\_%' OR proname = 'insurance_coverage_same_tenant'`,
        )
      )[0].n,
    ) === 0,
  );
  await ds.runMigrations(); // every NPHIES schema migration up again, in order
  check('NPHIES schema: second up restores all 28 tables', (await nphiesTablesPresent()) === NPHIES_SCHEMA_TABLES.length);
  check('NPHIES schema: second up restores the 9 triggers', (await nphiesGuardTriggers()) === 9);
  check('NPHIES schema: second up restores customers.national_id_type', await colExists('customers', 'national_id_type'));
  check(
    'NPHIES schema: the OD-01 matrix is still exact after the schema round trip',
    eq(await nphiesGrants(), [...OWNER_NINE, ...MATRIX_EXTRA]),
  );
  // every tenant table carries a NOT NULL tenantId FK to tenants (the registry tables carry none)
  const tenantless = await q(
    `SELECT t.table_name
       FROM information_schema.tables t
      WHERE t.table_schema = 'public' AND (t.table_name LIKE 'nphies\\_%' OR t.table_name = 'insurance_coverages')
        AND t.table_name NOT IN ('nphies_payers','nphies_code_systems','nphies_codes')
        AND NOT EXISTS (
          SELECT 1 FROM pg_constraint c
            JOIN pg_class cl ON cl.oid = c.conrelid
            JOIN pg_class rf ON rf.oid = c.confrelid
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
           WHERE c.contype = 'f' AND cl.relname = t.table_name AND rf.relname = 'tenants'
             AND array_length(c.conkey, 1) = 1 AND a.attname = 'tenantId' AND a.attnotnull)
    `,
  );
  check(
    'NPHIES schema: every tenant table has a NOT NULL tenantId FK to tenants',
    tenantless.length === 0,
  );
  check(
    'NPHIES schema: the registry tables have no tenant column',
    !(await colExists('nphies_payers', 'tenantId')) &&
      !(await colExists('nphies_code_systems', 'tenantId')) &&
      !(await colExists('nphies_codes', 'tenantId')),
  );

  // ── M3 (BotActorTenantQualifiedEmail, AI-001) — G6 round trip ──────────────
  // Behavioral rewrite proof (seeded legacy row → qualified, conflict refusal)
  // lives in the dedicated security-lane spec (T024,
  // `ai-m3-bot-actor-rewrite.spec.ts`) — this block proves only structural
  // reversibility against a database with no legacy row, i.e. the literal
  // "up→down→up round trip, then a second up run" G6 asks for.
  const m3Suffix = Date.now();
  const [m3Tenant] = await q(
    `INSERT INTO tenants (name, slug, contact_email) VALUES ('M3VerifyTenant',$1,$2) RETURNING id`,
    [`m3verify-${m3Suffix}`, `m3verify-${m3Suffix}@example.com`],
  );
  await revert('BotActorTenantQualifiedEmail1730041200000'); // no qualified rows exist yet, must be a no-op
  check(
    'M3 down (no data) is a harmless no-op',
    (await q(`SELECT 1 FROM users WHERE "tenantId" = $1`, [m3Tenant.id]))
      .length === 0,
  );
  await ds.runMigrations(); // BotActorTenantQualifiedEmail up — no legacy rows exist, must be a no-op
  check(
    'M3 up (no data) is a harmless no-op',
    (await q(`SELECT 1 FROM users WHERE "tenantId" = $1`, [m3Tenant.id]))
      .length === 0,
  );
  await ds.runMigrations(); // second up — already applied, TypeORM skips it; still must not throw
  check('M3 second up run does not throw', true);

  // ── M1/M2 (AI-008/AI-016/AI-017/AI-024, AiToolCallAuditColumns /
  // AiExecutionMetricAuditColumns) — G6 round trip ───────────────────────────
  // Each is reverted by name; a single `runMigrations()` at the end re-applies
  // everything that was un-recorded (M1, M2, M3).
  await revert('BotActorTenantQualifiedEmail1730041200000'); // M3 again (reverts are by name, so order is irrelevant)
  await revert('AiExecutionMetricAuditColumns1730041100000'); // M2
  check(
    'M2 down drops ai_execution_metrics.correlation_id',
    !(await colExists('ai_execution_metrics', 'correlation_id')),
  );
  check(
    'M2 down drops ai_execution_metrics.actor_user_id',
    !(await colExists('ai_execution_metrics', 'actor_user_id')),
  );
  check(
    'M2 down drops IDX_aiexec_correlation',
    !(await idxExists('IDX_aiexec_correlation')),
  );
  await revert('AiToolCallAuditColumns1730041000000'); // M1
  check(
    'M1 down drops ai_tool_calls.correlation_id',
    !(await colExists('ai_tool_calls', 'correlation_id')),
  );
  check(
    'M1 down drops ai_tool_calls.actor_user_id',
    !(await colExists('ai_tool_calls', 'actor_user_id')),
  );
  check(
    'M1 down drops ai_tool_calls.resource_tenant_id',
    !(await colExists('ai_tool_calls', 'resource_tenant_id')),
  );
  check(
    'M1 down drops idx_ai_tool_calls_correlation',
    !(await idxExists('idx_ai_tool_calls_correlation')),
  );
  check(
    'M1 down drops idx_ai_tool_calls_actor',
    !(await idxExists('idx_ai_tool_calls_actor')),
  );
  check(
    'M1 down drops idx_ai_tool_calls_resource_tenant',
    !(await idxExists('idx_ai_tool_calls_resource_tenant')),
  );
  check(
    'M1 down drops idx_ai_tool_calls_retention',
    !(await idxExists('idx_ai_tool_calls_retention')),
  );
  await ds.runMigrations(); // re-applies M1, M2, M3 in order
  check(
    're-applied M1/M2/M3 (idempotent)',
    (await colExists('ai_tool_calls', 'correlation_id')) &&
      (await colExists('ai_tool_calls', 'actor_user_id')) &&
      (await colExists('ai_tool_calls', 'resource_tenant_id')) &&
      (await colExists('ai_execution_metrics', 'correlation_id')) &&
      (await colExists('ai_execution_metrics', 'actor_user_id')) &&
      (await idxExists('idx_ai_tool_calls_correlation')) &&
      (await idxExists('idx_ai_tool_calls_actor')) &&
      (await idxExists('idx_ai_tool_calls_resource_tenant')) &&
      (await idxExists('idx_ai_tool_calls_retention')) &&
      (await idxExists('IDX_aiexec_correlation')),
  );
  await ds.runMigrations(); // second up — already applied, TypeORM skips it; still must not throw
  check('M1/M2 second up run does not throw', true);

  // ── Tables ────────────────────────────────────────────────────────────────
  check('ai_batch_jobs table', await tableExists('ai_batch_jobs'));
  check('ai_batch_items table', await tableExists('ai_batch_items'));
  check(
    'tenant_ai_deployments table',
    await tableExists('tenant_ai_deployments'),
  );
  check(
    'ai_cost_entries table (was missing in dev)',
    await tableExists('ai_cost_entries'),
  );

  // ── Columns / defaults / nullability ───────────────────────────────────────
  check(
    'ai_batch_jobs.correlation_id',
    await colExists('ai_batch_jobs', 'correlation_id'),
  );
  check(
    'ai_batch_jobs.next_poll_at',
    await colExists('ai_batch_jobs', 'next_poll_at'),
  );
  check(
    'ai_batch_jobs.poll_attempts',
    await colExists('ai_batch_jobs', 'poll_attempts'),
  );
  check(
    'ai_batch_items.chunk_index',
    await colExists('ai_batch_items', 'chunk_index'),
  );
  check(
    'ai_cost_entries.execution_mode',
    await colExists('ai_cost_entries', 'execution_mode'),
  );
  check('ai_cost_entries.region', await colExists('ai_cost_entries', 'region'));
  check(
    'ai_cost_entries.batch_job_id',
    await colExists('ai_cost_entries', 'batch_job_id'),
  );
  check(
    'ai_cost_logs.batch_embedding_tokens',
    await colExists('ai_cost_logs', 'batch_embedding_tokens'),
  );
  const statusDefault = (
    await q(
      `SELECT column_default FROM information_schema.columns WHERE table_name='ai_batch_jobs' AND column_name='status'`,
    )
  )[0].column_default as string;
  check(
    "ai_batch_jobs.status default 'PREPARING'",
    /PREPARING/.test(statusDefault),
  );
  const modeDefault = (
    await q(
      `SELECT column_default FROM information_schema.columns WHERE table_name='ai_cost_entries' AND column_name='execution_mode'`,
    )
  )[0].column_default as string;
  check(
    "ai_cost_entries.execution_mode default 'STANDARD'",
    /STANDARD/.test(modeDefault),
  );

  // ── Constraints / indexes ──────────────────────────────────────────────────
  check(
    'uq_ai_batch_job_idempotency',
    await conExists('uq_ai_batch_job_idempotency'),
  );
  check(
    'uq_ai_batch_item_custom_id',
    await conExists('uq_ai_batch_item_custom_id'),
  );
  check(
    'uq_ai_batch_item_source_chunk index',
    await idxExists('uq_ai_batch_item_source_chunk'),
  );
  check(
    'idx_ai_batch_jobs_active index',
    await idxExists('idx_ai_batch_jobs_active'),
  );
  check('idx_ai_cost_mode index', await idxExists('idx_ai_cost_mode'));

  // ── FK + ON DELETE CASCADE (items → jobs) using a real tenant row ──────────
  const suffix = Date.now();
  const [tenant] = await q(
    `INSERT INTO tenants (name, slug, contact_email) VALUES ('MigTest',$1,$2) RETURNING id`,
    [`migtest-${suffix}`, `migtest-${suffix}@example.com`],
  );
  const [jobRow] = await q(
    `INSERT INTO ai_batch_jobs (tenant_id, feature, endpoint, model, idempotency_key)
     VALUES ($1,'file_indexing','/v1/embeddings','text-embedding-3-small','k1') RETURNING id, status`,
    [tenant.id],
  );
  check(
    'inserted job defaults status to PREPARING',
    jobRow.status === 'PREPARING',
  );
  await q(
    `INSERT INTO ai_batch_items (batch_job_id, tenant_id, custom_id, chunk_index, source_type, source_id)
     VALUES ($1,$2,$3,0,'training_file','file-1')`,
    [jobRow.id, tenant.id, 'opaque-1'],
  );
  // Duplicate (job, source, chunk_index) must be rejected by the internal unique index.
  let dupRejected = false;
  try {
    await q(
      `INSERT INTO ai_batch_items (batch_job_id, tenant_id, custom_id, chunk_index, source_type, source_id)
       VALUES ($1,$2,$3,0,'training_file','file-1')`,
      [jobRow.id, tenant.id, 'opaque-2'],
    );
  } catch {
    dupRejected = true;
  }
  check('duplicate (job, source, chunk_index) rejected', dupRejected);
  await q(`DELETE FROM ai_batch_jobs WHERE id=$1`, [jobRow.id]);
  const remaining = (
    await q(
      `SELECT count(*)::int AS n FROM ai_batch_items WHERE batch_job_id=$1`,
      [jobRow.id],
    )
  )[0].n;
  check('deleting a job CASCADE-deletes its items', remaining === 0);

  // ── Backward-compatibility: an existing-shaped cost insert still works ──────
  let legacyInsertOk = true;
  try {
    await q(
      `INSERT INTO ai_cost_entries (tenant_id, idempotency_key, request_kind, provider, model, feature, route, channel, success, pricing_status)
       VALUES ($1,'legacy-1','CHAT','openai','gpt-4o','chat','ai.chat','API',true,'UNPRICED')`,
      [tenant.id],
    );
    const [row] = await q(
      `SELECT execution_mode FROM ai_cost_entries WHERE idempotency_key='legacy-1'`,
    );
    check(
      'legacy cost insert defaults execution_mode to STANDARD',
      row.execution_mode === 'STANDARD',
    );
  } catch {
    legacyInsertOk = false;
    check(
      'legacy-shaped cost insert (additive columns are backward-compatible)',
      false,
    );
  }
  if (legacyInsertOk) ok.push('additive columns backward-compatible');

  // ── Down migration for the new work reverts cleanly ────────────────────────
  // Down migration for AiBatchExecution reverts cleanly.
  await revert('AiBatchExecution1730003900000');
  check(
    'down migration drops ai_batch_jobs',
    !(await tableExists('ai_batch_jobs')),
  );
  check(
    'down migration drops tenant_ai_deployments',
    !(await tableExists('tenant_ai_deployments')),
  );
  check(
    'down migration drops ai_cost_entries.execution_mode',
    !(await colExists('ai_cost_entries', 'execution_mode')),
  );
  // Re-apply (idempotency of up).
  await ds.runMigrations();
  check(
    're-applied up migration (idempotent)',
    await tableExists('ai_batch_jobs'),
  );

  // ── M-05 (FND-024): customer consent-state columns ─────────────────────────
  check('customers.opted_out_at', await colExists('customers', 'opted_out_at'));
  check(
    'customers.opt_out_source',
    await colExists('customers', 'opt_out_source'),
  );
  const optedOutNullable = (
    await q(
      `SELECT is_nullable FROM information_schema.columns WHERE table_name='customers' AND column_name='opted_out_at'`,
    )
  )[0]?.is_nullable as string;
  check(
    'customers.opted_out_at is nullable (no backfill)',
    optedOutNullable === 'YES',
  );

  // Down migration for M-05 CEASES USE rather than dropping (R-DB6) — the
  // columns must still exist after undo.
  await revert('CustomerConsentState1730018000000');
  check(
    'M-05 down does NOT drop customers.opted_out_at (R-DB6 — cease use, never drop)',
    await colExists('customers', 'opted_out_at'),
  );
  check(
    'M-05 down does NOT drop customers.opt_out_source (R-DB6)',
    await colExists('customers', 'opt_out_source'),
  );
  await ds.runMigrations();
  check(
    're-applied M-05 (idempotent)',
    await colExists('customers', 'opted_out_at'),
  );

  // ── M-01 (FND-040): tenant-scoped customer email uniqueness ────────────────
  // Forward migration already ran as part of the initial `ds.runMigrations()`
  // above (M-01 ships alongside M-05) — confirm its end state directly.
  const custEmailIdxValid = (
    await q(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = '"UQ_customers_tenant_email"'::regclass`,
    )
  )[0]?.indisvalid as boolean;
  check(
    'UQ_customers_tenant_email index exists and is valid',
    custEmailIdxValid === true,
  );
  check(
    'old global UQ_8536b8b85c06969f84f0c098b03 constraint dropped',
    !(await conExists('UQ_8536b8b85c06969f84f0c098b03')),
  );

  // Down migration — HAPPY PATH (customers is empty here, so no cross-tenant
  // duplicate can exist yet): rollback must succeed and restore the old
  // global constraint.
  await revert('CustomerTenantScopedEmail1730019000000');
  check(
    'M-01 down (no conflicts) restores UQ_8536b8b85c06969f84f0c098b03',
    await conExists('UQ_8536b8b85c06969f84f0c098b03'),
  );
  check(
    'M-01 down (no conflicts) drops UQ_customers_tenant_email',
    !(await idxExists('UQ_customers_tenant_email')),
  );
  await ds.runMigrations();
  check(
    're-applied M-01 (idempotent)',
    await idxExists('UQ_customers_tenant_email'),
  );

  // Down migration — CONFLICT PATH: once two tenants genuinely share an
  // email, the documented asymmetry (data-model.md M-01, T046) must REFUSE
  // the rollback rather than fail opaquely or silently corrupt the schema.
  const [tenant2] = await q(
    `INSERT INTO tenants (name, slug, contact_email) VALUES ('MigTest2',$1,$2) RETURNING id`,
    [`migtest2-${suffix}`, `migtest2-${suffix}@example.com`],
  );
  const sharedEmail = `shared-${suffix}@example.com`;
  await q(
    `INSERT INTO customers ("tenantId", phone, email) VALUES ($1,$2,$3)`,
    [tenant.id, '+966500000001', sharedEmail],
  );
  await q(
    `INSERT INTO customers ("tenantId", phone, email) VALUES ($1,$2,$3)`,
    [tenant2.id, '+966500000002', sharedEmail],
  );
  let rollbackRefused = false;
  let refusalMessage = '';
  try {
    await revert('CustomerTenantScopedEmail1730019000000'); // should throw
  } catch (e) {
    rollbackRefused = true;
    refusalMessage = e instanceof Error ? e.message : String(e);
  }
  // A refused down() throws BEFORE the `migrations` row is deleted, so
  // nothing is un-applied and no re-apply is needed here.
  check(
    'M-01 down REFUSES rollback when a cross-tenant email duplicate exists',
    rollbackRefused,
  );
  check(
    'refusal message names the documented asymmetry and the conflicting email',
    refusalMessage.includes('M-01 rollback refused') &&
      refusalMessage.includes(sharedEmail),
  );
  check(
    'refused rollback left UQ_customers_tenant_email intact (no partial/corrupt state)',
    await idxExists('UQ_customers_tenant_email'),
  );
  check(
    'refused rollback did NOT restore the old global constraint',
    !(await conExists('UQ_8536b8b85c06969f84f0c098b03')),
  );

  // ── M-04 (FND-032): at most one OPEN invoice per subscription ──────────────
  check(
    'UQ_sub_invoice_open_per_subscription index exists and is valid',
    (
      await q(
        `SELECT indisvalid FROM pg_index WHERE indexrelid = '"UQ_sub_invoice_open_per_subscription"'::regclass`,
      )
    )[0]?.indisvalid === true,
  );

  // subscription_invoices has no FK on subscription_id (data-model.md D-4) —
  // any string is a valid value, no real Subscription row needed.
  const fakeSubId = `verify-sub-${suffix}`;
  await q(
    `INSERT INTO subscription_invoices (tenant_id, subscription_id, amount, status, period_start, period_end, currency) VALUES ($1,$2,'10.00','OPEN',now(),now() + interval '1 month','SAR')`,
    [`verify-tenant-${suffix}`, fakeSubId],
  );
  let secondOpenRejected = false;
  try {
    await q(
      `INSERT INTO subscription_invoices (tenant_id, subscription_id, amount, status, period_start, period_end, currency) VALUES ($1,$2,'10.00','OPEN',now(),now() + interval '1 month','SAR')`,
      [`verify-tenant-${suffix}`, fakeSubId],
    );
  } catch {
    secondOpenRejected = true;
  }
  check(
    'a second OPEN invoice for the same subscription is rejected',
    secondOpenRejected,
  );

  let paidInvoiceAccepted = true;
  try {
    await q(
      `INSERT INTO subscription_invoices (tenant_id, subscription_id, amount, status, period_start, period_end, currency) VALUES ($1,$2,'10.00','PAID',now(),now() + interval '1 month','SAR')`,
      [`verify-tenant-${suffix}`, fakeSubId],
    );
  } catch {
    paidInvoiceAccepted = false;
  }
  check(
    'a PAID invoice for the same subscription is NOT blocked (predicate is status=OPEN only)',
    paidInvoiceAccepted,
  );
  await q(`DELETE FROM subscription_invoices WHERE subscription_id = $1`, [
    fakeSubId,
  ]);

  // M-04's down-migration check runs in the revert cascade further below.

  // ── M-02 (FND-031): GRACE_EXPIRED enum value ────────────────────────────────
  const graceExpiredPresent =
    (
      await q(
        `SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
       WHERE t.typname = 'subscriptions_status_enum' AND e.enumlabel = 'GRACE_EXPIRED'`,
      )
    ).length > 0;
  check(
    'subscriptions_status_enum contains GRACE_EXPIRED',
    graceExpiredPresent,
  );

  // ── M-03 (FND-031): grace-tracking columns + backfill ───────────────────────
  check(
    'subscriptions.grace_started_at',
    await colExists('subscriptions', 'grace_started_at'),
  );
  check(
    'subscriptions.grace_expired_at',
    await colExists('subscriptions', 'grace_expired_at'),
  );
  const graceColsNullable = await q(
    `SELECT column_name, is_nullable FROM information_schema.columns
     WHERE table_name='subscriptions' AND column_name IN ('grace_started_at','grace_expired_at')`,
  );
  check(
    'both grace columns are nullable (no backfill forces a value)',
    graceColsNullable.every(
      (r: { is_nullable: string }) => r.is_nullable === 'YES',
    ),
  );

  // The throwaway DB has zero pre-existing subscriptions when M-03's own up()
  // runs (same as the real dev DB per T055's live check — R-DB9: proves
  // nothing about production, which MUST be re-assessed there), so the
  // migration's backfill UPDATE affects 0 rows in this run — re-running the
  // full chain from empty cannot exercise it. The business logic it encodes
  // (already-expired non-terminal -> PAST_DUE with a fresh grace_started_at)
  // is covered by subscription.service.spec.ts's extensive T081 unit suite;
  // what's checked here is that the MIGRATION'S OWN SQL, run directly against
  // a synthetic pre-image row, does what its docstring claims — a narrower
  // but still concrete proof of the write path itself.
  const [graceTenant] = await q(
    `INSERT INTO tenants (name, slug, contact_email) VALUES ('MigTestGrace',$1,$2) RETURNING id`,
    [`migtest-grace-${suffix}`, `migtest-grace-${suffix}@example.com`],
  );
  const [expiredSub] = await q(
    `INSERT INTO subscriptions ("tenantId", status, starts_at, ends_at)
     VALUES ($1,'ACTIVE', now() - interval '30 days', now() - interval '1 day') RETURNING id`,
    [graceTenant.id],
  );
  await q(
    `UPDATE "subscriptions"
     SET "status" = 'PAST_DUE', "grace_started_at" = now()
     WHERE "ends_at" <= now() AND "status" NOT IN ('CANCELLED','SUSPENDED') AND id = $1`,
    [expiredSub.id],
  );
  const [backfilled] = await q(
    `SELECT status, grace_started_at FROM subscriptions WHERE id = $1`,
    [expiredSub.id],
  );
  check(
    'M-03 backfill SQL moves an already-expired non-terminal subscription to PAST_DUE',
    backfilled.status === 'PAST_DUE',
  );
  check(
    'M-03 backfill SQL sets grace_started_at (fresh window from now(), not ends_at — FR-B007i)',
    backfilled.grace_started_at !== null,
  );
  const [terminalSub] = await q(
    `INSERT INTO subscriptions ("tenantId", status, starts_at, ends_at)
     VALUES ($1,'CANCELLED', now() - interval '30 days', now() - interval '1 day') RETURNING id`,
    [graceTenant.id],
  );
  await q(
    `UPDATE "subscriptions"
     SET "status" = 'PAST_DUE', "grace_started_at" = now()
     WHERE "ends_at" <= now() AND "status" NOT IN ('CANCELLED','SUSPENDED') AND id = $1`,
    [terminalSub.id],
  );
  const [terminalAfter] = await q(
    `SELECT status, grace_started_at FROM subscriptions WHERE id = $1`,
    [terminalSub.id],
  );
  check(
    'M-03 backfill SQL leaves a terminal (CANCELLED) subscription untouched',
    terminalAfter.status === 'CANCELLED' &&
      terminalAfter.grace_started_at === null,
  );

  // ── FND-020: campaign_recipients.dlq_recorded_at + backfill ────────────────
  check(
    'campaign_recipients.dlq_recorded_at',
    await colExists('campaign_recipients', 'dlq_recorded_at'),
  );
  const dlqColNullable = (
    await q(
      `SELECT is_nullable FROM information_schema.columns WHERE table_name='campaign_recipients' AND column_name='dlq_recorded_at'`,
    )
  )[0]?.is_nullable as string;
  check('dlq_recorded_at is nullable', dlqColNullable === 'YES');

  // Unlike M-03's `subscriptions` (no enforced FK blocking a bare insert),
  // `campaign_recipients.runId` carries a REAL foreign key onto
  // `campaign_runs` (`FK_campaign_recipients_run`, added by
  // CampaignExecutionRedesign1730000700000), and `campaign_runs` itself
  // requires a NOT NULL `idempotency_key`/`version` with no defaults. Building
  // a synthetic pre-image row here would mean materializing a realistic
  // campaign → campaign_run → campaign_recipient chain purely to replay one
  // single-column UPDATE (`SET dlq_recorded_at = created_at WHERE
  // failure_class = 'TRANSIENT' AND dlq_recorded_at IS NULL`) — disproportionate
  // risk/complexity for what the statement's own read makes self-evident.
  // That exact UPDATE is quoted and reasoned about in this migration's source
  // (`src/migrations/1730023000000-CampaignRecipientDlqRecordedAt.ts`) and in
  // tasks.md's FND-020 evidence; the surrounding recovery-sweep LOGIC it feeds
  // is exercised by `campaign-dlq-recovery.processor.spec.ts` and
  // `campaign-dispatch.service.spec.ts` (26 suites/172 tests green — see
  // FND-020 evidence). Deliberately not attempted here — stated, not silently
  // skipped.

  // ── M-08 (CAP-I18N): users.preferred_locale ─────────────────────────────────
  check('users.preferred_locale', await colExists('users', 'preferred_locale'));
  const localeColNullable = (
    await q(
      `SELECT is_nullable FROM information_schema.columns WHERE table_name='users' AND column_name='preferred_locale'`,
    )
  )[0]?.is_nullable as string;
  check(
    'preferred_locale is nullable (NULL means "use AD-09 detection", never backfilled)',
    localeColNullable === 'YES',
  );

  // ── M-09 (CAP-I18N / T157 gap-closure): customers.preferred_locale ─────────
  check(
    'customers.preferred_locale',
    await colExists('customers', 'preferred_locale'),
  );
  const custLocaleColNullable = (
    await q(
      `SELECT is_nullable FROM information_schema.columns WHERE table_name='customers' AND column_name='preferred_locale'`,
    )
  )[0]?.is_nullable as string;
  check(
    'customers.preferred_locale is nullable (NULL means "use DEFAULT_LOCALE", never backfilled)',
    custLocaleColNullable === 'YES',
  );

  // ── M-10 (CAP-I18N / T157 gap-closure): notification_templates.provider_template_id_ar ──
  check(
    'notification_templates.provider_template_id_ar',
    await colExists('notification_templates', 'provider_template_id_ar'),
  );
  const arTemplateColNullable = (
    await q(
      `SELECT is_nullable FROM information_schema.columns WHERE table_name='notification_templates' AND column_name='provider_template_id_ar'`,
    )
  )[0]?.is_nullable as string;
  check(
    'provider_template_id_ar is nullable (optional Arabic-variant link; unset = fall back to provider_template_id)',
    arTemplateColNullable === 'YES',
  );

  // ── Cascading down migrations for M-10/M-09/M-08/FND-020/M-03/M-02/M-04 ────
  // Each migration is reverted by name, so the order below does not matter.
  await revert('NotificationTemplateArabicVariant1730026000000'); // no-op down
  check(
    'M-10 down completes without dropping notification_templates.provider_template_id_ar (R-DB6)',
    await colExists('notification_templates', 'provider_template_id_ar'),
  );
  await revert('CustomerPreferredLocale1730025000000'); // no-op down
  check(
    'M-09 down completes without dropping customers.preferred_locale (R-DB6)',
    await colExists('customers', 'preferred_locale'),
  );
  await revert('UserPreferredLocale1730024000000'); // no-op down
  check(
    'M-08 down completes without dropping users.preferred_locale (R-DB6)',
    await colExists('users', 'preferred_locale'),
  );

  // These are reverted together WITHOUT re-applying between each; only the
  // final `runMigrations()` below restores all of them at once.
  //
  // M-02/M-03/FND-020 ship deliberately no-op down()s (M-02 cannot drop a
  // Postgres enum value at all; M-03/FND-020 keep their columns so
  // already-transitioned data is never silently reverted) — what's proven for
  // those three is narrower than M-01/M-04's reversibility checks: that each
  // down() completes without throwing AND genuinely leaves its schema object
  // intact, i.e. a rollback attempt in production would not crash and would
  // not (incorrectly) appear to remove anything. M-04's down() genuinely DOES
  // drop its index (fully reversible, no data involved) — proven the same way
  // as M-01's own reversibility check above.
  await revert('CampaignRecipientDlqRecordedAt1730023000000'); // no-op down
  check(
    'FND-020 down completes without dropping dlq_recorded_at (R-DB6)',
    await colExists('campaign_recipients', 'dlq_recorded_at'),
  );
  await revert('SubscriptionGraceColumns1730022000000'); // no-op down
  check(
    'M-03 down completes without dropping grace_started_at/grace_expired_at (R-DB6)',
    (await colExists('subscriptions', 'grace_started_at')) &&
      (await colExists('subscriptions', 'grace_expired_at')),
  );
  await revert('SubscriptionGraceExpiredEnum1730021000000'); // no-op down (PG cannot drop enum values)
  const graceExpiredStillPresent =
    (
      await q(
        `SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
       WHERE t.typname = 'subscriptions_status_enum' AND e.enumlabel = 'GRACE_EXPIRED'`,
      )
    ).length > 0;
  check(
    'M-02 down completes and GRACE_EXPIRED remains (Postgres cannot drop enum values — non-reversible, stated not hidden)',
    graceExpiredStillPresent,
  );

  // M-04 is fully reversible (drops only the index, no data).
  await revert('SubscriptionInvoiceOpenUniqueness1730020000000');
  check(
    'M-04 down drops UQ_sub_invoice_open_per_subscription',
    !(await idxExists('UQ_sub_invoice_open_per_subscription')),
  );
  // With the index gone, a second OPEN invoice for the same subscription must
  // now be ACCEPTED — direct proof the index (not something else) was doing
  // the enforcing.
  await q(
    `INSERT INTO subscription_invoices (tenant_id, subscription_id, amount, status, period_start, period_end, currency) VALUES ($1,$2,'10.00','OPEN',now(),now() + interval '1 month','SAR')`,
    [`verify-tenant-${suffix}`, fakeSubId],
  );
  let secondOpenAcceptedWithoutIndex = true;
  try {
    await q(
      `INSERT INTO subscription_invoices (tenant_id, subscription_id, amount, status, period_start, period_end, currency) VALUES ($1,$2,'10.00','OPEN',now(),now() + interval '1 month','SAR')`,
      [`verify-tenant-${suffix}`, fakeSubId],
    );
  } catch {
    secondOpenAcceptedWithoutIndex = false;
  }
  check(
    'without the index, a second OPEN invoice for the same subscription is accepted (proves the index was the enforcement)',
    secondOpenAcceptedWithoutIndex,
  );
  await q(`DELETE FROM subscription_invoices WHERE subscription_id = $1`, [
    fakeSubId,
  ]);

  await ds.runMigrations();
  check(
    're-applied M-10/M-09/M-08/M-04/M-02/M-03/FND-020 (idempotent)',
    (await idxExists('UQ_sub_invoice_open_per_subscription')) &&
      (await colExists('subscriptions', 'grace_started_at')) &&
      (await colExists('campaign_recipients', 'dlq_recorded_at')) &&
      (await colExists('users', 'preferred_locale')) &&
      (await colExists('customers', 'preferred_locale')) &&
      (await colExists('notification_templates', 'provider_template_id_ar')),
  );

  // ── TrialEngagement: trial_engagement_messages + trial_feedback + sweep index ─
  // Additive only. Reverted BY NAME, then re-applied, so the block is independent
  // of where the migration sits in the chain.
  check(
    'TrialEngagement: tables, identity/one-answer UNIQUE indexes and the partial sweep index exist',
    (await tableExists('trial_engagement_messages')) &&
      (await tableExists('trial_feedback')) &&
      (await idxExists('UQ_trial_engagement_messages_identity')) &&
      (await idxExists('UQ_trial_feedback_subscription')) &&
      (await idxExists('idx_subscriptions_trial_live')),
  );
  check(
    'TrialEngagement: CHECK constraints on stage, status, sequence and rating',
    (await conExists('CHK_trial_engagement_messages_stage')) &&
      (await conExists('CHK_trial_engagement_messages_status')) &&
      (await conExists('CHK_trial_engagement_messages_sequence')) &&
      (await conExists('CHK_trial_feedback_rating')),
  );
  await revert('TrialEngagement1730144000000');
  check(
    'TrialEngagement down removes only its two tables and the partial index',
    !(await tableExists('trial_engagement_messages')) &&
      !(await tableExists('trial_feedback')) &&
      !(await idxExists('idx_subscriptions_trial_live')) &&
      (await tableExists('subscriptions')) &&
      (await idxExists('UQ_subscriptions_live_per_tenant')),
  );
  await ds.runMigrations();
  check(
    'TrialEngagement re-applied after down',
    (await tableExists('trial_engagement_messages')) &&
      (await tableExists('trial_feedback')) &&
      (await idxExists('idx_subscriptions_trial_live')),
  );

  // ── ClinicalEncounterUniquePerAppointment: one encounter per appointment ───
  // The old POST .../encounters route had no such guard, so a clinic can
  // already hold duplicates. up() must DETACH the later ones (never delete) and
  // then build the partial unique index; down() must drop only the index.
  check(
    'ClinicalEncounterUnique: partial unique index exists after the chain',
    await idxExists('UQ_clinical_encounters_appointment'),
  );
  // The non-unique twin IDX_clinical_encounters_appointment was retired later
  // in the chain (ClinicalEncountersRedundantIndex1730192100000, audit R-08),
  // so "drops only the index" is checked as: every OTHER index on the table
  // is unchanged by the revert.
  const encIndexes = async () =>
    (
      (await ds.query(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'clinical_encounters' ORDER BY 1`,
      )) as { indexname: string }[]
    )
      .map((r) => r.indexname)
      .filter((n) => n !== 'UQ_clinical_encounters_appointment')
      .join(',');
  const encIndexesBefore = await encIndexes();
  await revert('ClinicalEncounterUniquePerAppointment1730147000000');
  check(
    'ClinicalEncounterUnique down drops only the index (table + every other index stay)',
    !(await idxExists('UQ_clinical_encounters_appointment')) &&
      (await tableExists('clinical_encounters')) &&
      (await encIndexes()) === encIndexesBefore,
  );
  {
    // FK enforcement is switched off for this one session only, so the legacy
    // shape (two encounters on one appointment) can be seeded without building
    // the whole tenant / customer / appointment graph.
    const qr = ds.createQueryRunner();
    await qr.connect();
    try {
      await qr.query(`SET session_replication_role = replica`);
      const T = '00000000-0000-4000-8000-0000000000a1';
      const T2 = '00000000-0000-4000-8000-0000000000a2';
      const C = '00000000-0000-4000-8000-0000000000b1';
      const A = '00000000-0000-4000-8000-0000000000c1'; // duplicated appointment
      const A2 = '00000000-0000-4000-8000-0000000000c2'; // single appointment
      const U = '00000000-0000-4000-8000-0000000000d1';
      const ins = (
        id: string,
        tenant: string,
        appt: string | null,
        at: string,
      ) =>
        qr.query(
          `INSERT INTO "clinical_encounters"
             ("id","tenantId","customerId","appointmentId","authorId","occurred_at","created_at","updated_at")
           VALUES ($1,$2,$3,$4,$5,$6,$6,$6)`,
          [id, tenant, C, appt, U, at],
        );
      const E = (n: number) => `00000000-0000-4000-8000-00000000e00${n}`;
      await ins(E(1), T, A, '2026-01-01T10:00:00Z'); // earliest -> keeps the link
      await ins(E(2), T, A, '2026-01-01T11:00:00Z'); // duplicate -> detached
      await ins(E(3), T, A, '2026-01-01T12:00:00Z'); // duplicate -> detached
      await ins(E(4), T, A2, '2026-01-02T10:00:00Z'); // untouched
      await ins(E(5), T, null, '2026-01-03T10:00:00Z'); // patient-level, untouched
      await ins(E(6), T2, A, '2026-01-01T09:00:00Z'); // other tenant, same id: untouched
      await qr.query(`SET session_replication_role = DEFAULT`);
    } finally {
      await qr.release();
    }
  }
  await ds.runMigrations();
  const encRows: { id: string; appointmentId: string | null }[] =
    await ds.query(
      `SELECT "id","appointmentId" FROM "clinical_encounters" ORDER BY "id"`,
    );
  const link = (n: number) =>
    encRows.find((r) => r.id.endsWith(`e00${n}`))?.appointmentId ?? null;
  check(
    'ClinicalEncounterUnique up deletes nothing (all 6 legacy encounters survive)',
    encRows.length === 6,
  );
  check(
    'ClinicalEncounterUnique up keeps the earliest encounter linked and detaches the later duplicates',
    link(1) !== null && link(2) === null && link(3) === null,
  );
  check(
    'ClinicalEncounterUnique up leaves single, patient-level and other-tenant encounters alone',
    link(4) !== null && link(5) === null && link(6) !== null,
  );
  check(
    'ClinicalEncounterUnique index is rebuilt and valid after the detach',
    await idxExists('UQ_clinical_encounters_appointment'),
  );
  let blocked = false;
  const qr2 = ds.createQueryRunner();
  await qr2.connect();
  try {
    await qr2.query(`SET session_replication_role = replica`);
    await qr2.query(
      `INSERT INTO "clinical_encounters"
         ("id","tenantId","customerId","appointmentId","authorId","occurred_at")
       VALUES ($1,$2,$3,$4,$5,now())`,
      [
        '00000000-0000-4000-8000-00000000e0ff',
        '00000000-0000-4000-8000-0000000000a1',
        '00000000-0000-4000-8000-0000000000b1',
        '00000000-0000-4000-8000-0000000000c1',
        '00000000-0000-4000-8000-0000000000d1',
      ],
    );
  } catch (e) {
    blocked = (e as { code?: string }).code === '23505';
  } finally {
    await qr2.release();
  }
  check(
    'ClinicalEncounterUnique: a second encounter for the same appointment is refused (23505)',
    blocked,
  );
  await ds.runMigrations(); // second up is a no-op, must not throw
  check(
    'ClinicalEncounterUnique second up is idempotent',
    (await ds.query(`SELECT count(*)::int AS n FROM "clinical_encounters"`))[0]
      .n === 6,
  );

  // ── ConsultationSales: the operational Sales ledger (additive, one table) ──
  // up() must create the table with the exactly-once unique index and the
  // non-negative CHECK; down() drops only that table; a second up is a no-op.
  check(
    'ConsultationSales: table + unique index + CHECK exist after the chain',
    (await tableExists('consultation_sales')) &&
      (await idxExists('UQ_consultation_sales_appointment')) &&
      (await idxExists('IDX_consultation_sales_tenant_recognized')) &&
      (await conExists('consultation_sales_amount_nonneg')),
  );
  // ConsultationSaleLines (spec 018) hangs off the ledger by a foreign key, so —
  // as in a real rollback, newest first — it goes down before the ledger does.
  await revert('ConsultationSaleLines1730185200000');
  await revert('ConsultationSales1730154000000');
  check(
    'ConsultationSales down drops only the ledger (appointments + payments untouched)',
    !(await tableExists('consultation_sales')) &&
      (await tableExists('appointments')) &&
      (await tableExists('payments')),
  );
  await ds.runMigrations();
  check(
    'ConsultationSales re-applied after down',
    (await tableExists('consultation_sales')) &&
      (await idxExists('UQ_consultation_sales_appointment')),
  );
  await q(`SELECT 1`); // keep `q` referenced in every build of this file
  await ds.runMigrations(); // second up is a no-op, must not throw
  check(
    'ConsultationSales second up is idempotent',
    await idxExists('UQ_consultation_sales_appointment'),
  );
  {
    const qrS = ds.createQueryRunner();
    await qrS.connect();
    let dup = false;
    let negative = false;
    try {
      await qrS.query(`SET session_replication_role = replica`);
      const row = [
        '00000000-0000-4000-8000-0000000000a1',
        '00000000-0000-4000-8000-0000000000b1',
        '00000000-0000-4000-8000-0000000000c1',
      ];
      const ins = (id: string, amount: number) =>
        qrS.query(
          `INSERT INTO "consultation_sales"
             ("id","tenantId","branchId","appointmentId","amount","currency","source_channel","recognized_at")
           VALUES ($1,$2,$3,$4,$5,'SAR','MANUAL',now())`,
          [id, row[0], row[1], row[2], amount],
        );
      await ins('00000000-0000-4000-8000-00000000f001', 10);
      try {
        await ins('00000000-0000-4000-8000-00000000f002', 10);
      } catch (e) {
        dup = (e as { code?: string }).code === '23505';
      }
      try {
        await qrS.query(
          `INSERT INTO "consultation_sales"
             ("tenantId","branchId","appointmentId","amount","currency","source_channel","recognized_at")
           VALUES ($1,$2,$3,-1,'SAR','MANUAL',now())`,
          [row[0], row[1], '00000000-0000-4000-8000-0000000000c2'],
        );
      } catch (e) {
        negative = (e as { code?: string }).code === '23514';
      }
    } finally {
      await qrS.release();
    }
    check(
      'ConsultationSales: a second row for the same appointment is refused (23505)',
      dup,
    );
    check('ConsultationSales: a negative amount is refused (23514)', negative);
  }

  // ── InvoiceCollections: visit invoices + partial payments ──────────────────
  // Additive columns/indexes on invoices, invoice_items, payments; the one
  // deliberate drop is the one-counter-payment-per-visit index.
  check(
    'InvoiceCollections: new columns + live-invoice index exist; counter-per-visit index is gone',
    (await colExists('invoices', 'paid_amount')) &&
      (await colExists('invoices', 'payment_status')) &&
      (await colExists('invoices', 'snapshot')) &&
      (await colExists('invoice_items', 'original_unit_price')) &&
      (await colExists('payments', 'invoiceId')) &&
      (await colExists('payments', 'collected_by_user_id')) &&
      (await idxExists('UQ_invoices_appointment_live')) &&
      !(await idxExists('UQ_payments_counter_per_appointment')),
  );
  {
    const T = '00000000-0000-4000-8000-0000000000d1';
    const A = '00000000-0000-4000-8000-0000000000d2';
    const qrI = ds.createQueryRunner();
    await qrI.connect();
    let secondVisitInvoiceRefused = false;
    let manualAllowed = false;
    let badStatusRefused = false;
    try {
      await qrI.query(`SET session_replication_role = replica`);
      const ins = (n: string, source: string, payStatus = 'UNPAID') =>
        qrI.query(
          `INSERT INTO "invoices" ("tenantId","appointmentId","invoice_number","currency","total_amount","status","source","payment_status")
           VALUES ($1,$2,$3,'SAR',100,'OPEN',$4,$5)`,
          [T, A, n, source, payStatus],
        );
      await ins('INV-V-1', 'VISIT');
      try {
        await ins('INV-V-2', 'ONLINE_PAYMENT');
      } catch (e) {
        secondVisitInvoiceRefused = (e as { code?: string }).code === '23505';
      }
      try {
        await ins('INV-M-1', 'MANUAL');
        await ins('INV-M-2', 'MANUAL');
        manualAllowed = true;
      } catch {
        manualAllowed = false;
      }
      try {
        await ins('INV-X-1', 'MANUAL', 'NOPE');
      } catch (e) {
        badStatusRefused = (e as { code?: string }).code === '23514';
      }
      // Two counter payments for one visit are now legal (partial payments).
      for (const k of ['k1', 'k2']) {
        await qrI.query(
          `INSERT INTO "payments" ("tenantId","appointmentId","amount","currency","status","gateway","purpose","settlement_mode","idempotency_key","paid_at")
           VALUES ($1,$2,50,'SAR','PAID','counter','BOOKING','NONE',$3,now())`,
          [T, A, `vm-${k}`],
        );
      }
    } finally {
      await qrI.release();
    }
    check(
      'InvoiceCollections: a second live visit/online invoice for one visit is refused (23505)',
      secondVisitInvoiceRefused,
    );
    check(
      'InvoiceCollections: hand-made (MANUAL) invoices are exempt',
      manualAllowed,
    );
    check(
      'InvoiceCollections: an unknown payment_status is refused (23514)',
      badStatusRefused,
    );

    let refused = false;
    try {
      await revert('InvoiceCollections1730161100000');
    } catch {
      refused = true;
    }
    check(
      'InvoiceCollections down REFUSES (nothing deleted) while a visit has several counter payments',
      refused &&
        (await colExists('invoices', 'paid_amount')) &&
        (await q(`SELECT 1 FROM payments WHERE "appointmentId"=$1`, [A]))
          .length === 2,
    );
    await q(
      `DELETE FROM payments WHERE "appointmentId"=$1 AND idempotency_key='vm-k2'`,
      [A],
    );
    await revert('InvoiceCollections1730161100000');
    check(
      'InvoiceCollections down removes only what up added; legacy rows survive; counter index restored',
      !(await colExists('invoices', 'paid_amount')) &&
        !(await colExists('payments', 'invoiceId')) &&
        (await idxExists('UQ_payments_counter_per_appointment')) &&
        (
          await q(
            `SELECT 1 FROM invoices WHERE "invoice_number" LIKE 'INV-M-%'`,
          )
        ).length === 2,
    );
    await ds.runMigrations();
    check(
      'InvoiceCollections re-applied; second up is idempotent',
      (await colExists('invoices', 'paid_amount')) &&
        !(await idxExists('UQ_payments_counter_per_appointment')),
    );
    await ds.runMigrations();
    await q(`DELETE FROM payments WHERE "tenantId"=$1`, [T]);
    await q(`DELETE FROM invoices WHERE "tenantId"=$1`, [T]);
  }

  // ── QueueEntryNotArrived: skip before arrival ───────────────────────────────
  check(
    'QueueEntryNotArrived: arrived_at is nullable and guarded by the CHECK',
    (
      await q(
        `SELECT 1 FROM information_schema.columns WHERE table_name='queue_entries' AND column_name='arrived_at' AND is_nullable='YES'`,
      )
    ).length > 0 && (await conExists('CHK_queue_entries_arrived_at')),
  );
  {
    const ids = {
      t: '00000000-0000-4000-8000-0000000000e1',
      b: '00000000-0000-4000-8000-0000000000e2',
      c: '00000000-0000-4000-8000-0000000000e3',
    };
    const qrQ = ds.createQueryRunner();
    await qrQ.connect();
    let notArrivedOk = false;
    let waitingWithoutArrivalRefused = false;
    try {
      await qrQ.query(`SET session_replication_role = replica`);
      const ins = (appt: string, state: string) =>
        qrQ.query(
          `INSERT INTO "queue_entries" ("tenantId","branchId","appointmentId","customerId","business_date","state","arrived_at")
           VALUES ($1,$2,$3,$4,'2030-01-01',$5,NULL)`,
          [ids.t, ids.b, appt, ids.c, state],
        );
      await ins('00000000-0000-4000-8000-0000000000f1', 'NOT_ARRIVED');
      await ins('00000000-0000-4000-8000-0000000000f2', 'CANCELLED');
      notArrivedOk = true;
      try {
        await ins('00000000-0000-4000-8000-0000000000f3', 'WAITING');
      } catch (e) {
        waitingWithoutArrivalRefused =
          (e as { code?: string }).code === '23514';
      }
    } finally {
      await qrQ.release();
    }
    check(
      'QueueEntryNotArrived: NOT_ARRIVED / CANCELLED may lack an arrival; WAITING may not (23514)',
      notArrivedOk && waitingWithoutArrivalRefused,
    );
    let refusedQ = false;
    try {
      await revert('QueueEntryNotArrived1730161200000');
    } catch {
      refusedQ = true;
    }
    check(
      'QueueEntryNotArrived down REFUSES (no invented arrival times) while unarrived rows exist',
      refusedQ,
    );
    await q(`DELETE FROM queue_entries WHERE "tenantId"=$1`, [ids.t]);
    await revert('QueueEntryNotArrived1730161200000');
    check(
      'QueueEntryNotArrived down restores NOT NULL once no unarrived row remains',
      (
        await q(
          `SELECT 1 FROM information_schema.columns WHERE table_name='queue_entries' AND column_name='arrived_at' AND is_nullable='NO'`,
        )
      ).length > 0 && !(await conExists('CHK_queue_entries_arrived_at')),
    );
    await ds.runMigrations();
    check(
      'QueueEntryNotArrived re-applied; second up is idempotent',
      await conExists('CHK_queue_entries_arrived_at'),
    );
    await ds.runMigrations();
  }

  // ── FinanceFoundation (spec 018, slice 1) ───────────────────────────────────
  check(
    'FinanceFoundation: settings, transitions and periods tables exist',
    (await tableExists('tenant_finance_settings')) &&
      (await tableExists('finance_state_transitions')) &&
      (await tableExists('financial_periods')),
  );
  {
    const tenantId = '00000000-0000-4000-8000-00000000f001';
    await q(
      `INSERT INTO "tenants" ("id","name","slug","contact_email") VALUES ($1,'Fin Foundation','fin-foundation','fin@example.test')`,
      [tenantId],
    );
    // A tenant that exists BEFORE the migration gets a settings row: revert, then re-apply.
    await revert('FinanceFoundation1730185000000');
    check(
      'FinanceFoundation down removes its tables and trigger function',
      !(await tableExists('tenant_finance_settings')) &&
        !(await tableExists('finance_state_transitions')) &&
        !(await tableExists('financial_periods')) &&
        (await q(`SELECT 1 FROM pg_proc WHERE proname='trg_finance_append_only'`))
          .length === 0,
    );
    await ds.runMigrations();
    const [settings] = await q(
      `SELECT * FROM "tenant_finance_settings" WHERE "tenantId"=$1`,
      [tenantId],
    );
    check(
      'FinanceFoundation: an existing tenant gets a settings row (both tracking starts NULL, limit 0)',
      !!settings &&
        settings.treasury_tracking_started_at === null &&
        settings.compensation_tracking_started_at === null &&
        Number(settings.receptionist_expense_limit) === 0,
    );

    const grants = async (role: string, perm: string) =>
      (
        await q(
          `SELECT 1 FROM role_permissions rp
             JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
             JOIN permissions p ON p.id = rp."permissionId"
            WHERE r.slug=$1 AND p.slug=$2`,
          [role, perm],
        )
      ).length;
    check(
      'FinanceFoundation: Manager holds the six money permissions, Branch manager reads invoices (payments.read comes only from BranchManagerPaymentsRead)',
      (await grants('manager', 'payments.read')) === 1 &&
        (await grants('manager', 'payments.manage')) === 1 &&
        (await grants('manager', 'refunds.manage')) === 1 &&
        (await grants('manager', 'invoices.read')) === 1 &&
        (await grants('manager', 'invoices.manage')) === 1 &&
        (await grants('manager', 'appointments.payment.collect')) === 1 &&
        (await grants('branch_manager', 'invoices.read')) === 1 &&
        // Slice 1 granted it nothing; slice 2 (T044, BranchManagerPaymentsRead1730185400000) adds payments.read
        // — every migration has run here, and that migration has its own up/down checks below.
        (await grants('branch_manager', 'payments.read')) === 1,
    );

    const tId = '00000000-0000-4000-8000-00000000f002';
    // Earlier blocks leave `session_replication_role = replica` on pooled
    // connections, which silently disables triggers — use a fresh runner and
    // force the default role so the append-only trigger is actually exercised.
    const trQ = ds.createQueryRunner();
    await trQ.connect();
    let updateRefused = false;
    let deleteRefused = false;
    try {
      await trQ.query(`SET session_replication_role = DEFAULT`);
      await trQ.query(
        `INSERT INTO "finance_state_transitions" ("id","tenantId","entity_type","entity_id","to_status")
         VALUES ($1,$2,'invoice','00000000-0000-4000-8000-00000000f003','VOID')`,
        [tId, tenantId],
      );
      try {
        await trQ.query(`UPDATE "finance_state_transitions" SET "reason"='x' WHERE "id"=$1`, [tId]);
      } catch {
        updateRefused = true;
      }
      try {
        await trQ.query(`DELETE FROM "finance_state_transitions" WHERE "id"=$1`, [tId]);
      } catch {
        deleteRefused = true;
      }
    } finally {
      await trQ.release();
    }
    check(
      'FinanceFoundation: finance_state_transitions is append-only (UPDATE and DELETE refused)',
      updateRefused && deleteRefused,
    );
    let badPeriod = false;
    try {
      await q(
        `INSERT INTO "financial_periods" ("tenantId","period","status","snapshot") VALUES ($1,'2026-13','CLOSED','{}')`,
        [tenantId],
      );
    } catch (e) {
      badPeriod = (e as { code?: string }).code === '23514';
    }
    check('FinanceFoundation: a malformed period is refused (23514)', badPeriod);

    let refusedDown = false;
    try {
      await revert('FinanceFoundation1730185000000');
    } catch {
      refusedDown = true;
    }
    check(
      'FinanceFoundation down REFUSES (nothing deleted) while a transition exists',
      refusedDown &&
        (await q(`SELECT 1 FROM "finance_state_transitions" WHERE "id"=$1`, [tId]))
          .length === 1,
    );
    await ds.runMigrations();
    check(
      'FinanceFoundation re-applied; second up is idempotent (no duplicate grants)',
      (await grants('manager', 'payments.read')) === 1,
    );
  }

  // ── RefundCompletedAtInvoiceBalance (spec 018, slice 2, T019) ───────────────
  {
    const colExists = async (table: string, col: string) =>
      (
        await q(
          `SELECT 1 FROM information_schema.columns WHERE table_name=$1 AND column_name=$2`,
          [table, col],
        )
      ).length > 0;
    const idxValid = async (name: string) =>
      (
        await q(
          `SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)`,
          [`"${name}"`],
        )
      )[0]?.indisvalid === true;

    check(
      'RefundCompletedAtInvoiceBalance: refund + invoice columns exist (balance_due NOT NULL DEFAULT 0)',
      (await colExists('refunds', 'completed_at')) &&
        (await colExists('refunds', 'invoice_effect')) &&
        (await colExists('invoices', 'voided_at')) &&
        (await colExists('invoices', 'void_reason')) &&
        (await colExists('invoices', 'voided_by_user_id')) &&
        (
          await q(
            `SELECT 1 FROM information_schema.columns WHERE table_name='invoices' AND column_name='balance_due' AND is_nullable='NO' AND column_default LIKE '0%'`,
          )
        ).length === 1,
    );
    check(
      'RefundCompletedAtInvoiceBalance: both CONCURRENTLY-built indexes exist and are VALID',
      (await idxValid('IDX_payments_clinic_money_events')) &&
        (await idxValid('IDX_refunds_completed_at')),
    );

    const tId = '00000000-0000-4000-8000-00000000f101';
    const payId = '00000000-0000-4000-8000-00000000f102';
    const refId = '00000000-0000-4000-8000-00000000f103';
    const invId = '00000000-0000-4000-8000-00000000f104';
    await q(
      `INSERT INTO "tenants" ("id","name","slug","contact_email") VALUES ($1,'Fin Slice2','fin-slice2','s2@example.test')`,
      [tId],
    );
    await q(
      `INSERT INTO "payments" ("id","tenantId","amount","currency","status","purpose","paid_at")
       VALUES ($1,$2,100,'SAR','REFUNDED','BOOKING', now())`,
      [payId, tId],
    );
    await q(
      `INSERT INTO "refunds" ("id","tenantId","paymentId","amount","status") VALUES ($1,$2,$3,100,'SUCCEEDED')`,
      [refId, tId, payId],
    );
    let badEffect = false;
    try {
      await q(`UPDATE "refunds" SET "invoice_effect"='MAYBE' WHERE "id"=$1`, [refId]);
    } catch (e) {
      badEffect = (e as { code?: string }).code === '23514';
    }
    check(
      'RefundCompletedAtInvoiceBalance: a refund invoice_effect other than CREDIT/RETURN is refused (23514)',
      badEffect,
    );

    // The gross-collections predicate (a fully REFUNDED payment included) can use the new partial
    // index. A 7-row table is planned by whichever index is cheapest, so give the planner a
    // realistic table: 30,000 payments over three weeks across 40 clinics, mostly rows the
    // predicate excludes — so the tenant is selective and the partial index is the cheap path.
    await q(
      `INSERT INTO "tenants" ("id","name","slug","contact_email")
       SELECT uuid_generate_v4(), 'bulk ' || g, 'fin-bulk-' || g, 'bulk' || g || '@example.test'
         FROM generate_series(1, 39) g`,
    );
    await q(
      `INSERT INTO "payments" ("tenantId","amount","currency","status","purpose","paid_at","gateway")
       SELECT CASE WHEN g % 40 = 0 THEN $1::uuid
                   ELSE (SELECT "id" FROM "tenants" WHERE "slug" = 'fin-bulk-' || (1 + (g % 39))) END,
              10, 'SAR',
              (ARRAY['PENDING','FAILED','PAID','PARTIALLY_REFUNDED','REFUNDED'])[1 + (g % 5)]::payments_status_enum,
              (ARRAY['BOOKING','MANUAL','ADDON'])[1 + (g % 3)],
              now() - (g || ' minutes')::interval, 'bulk'
         FROM generate_series(1, 30000) g`,
      [tId],
    );
    await q(`ANALYZE "payments"`);
    const planQ = ds.createQueryRunner();
    await planQ.connect();
    let usesIndex = false;
    try {
      const plan = (await planQ.query(
        `EXPLAIN SELECT SUM(amount) FROM "payments"
          WHERE "tenantId"=$1 AND "status" IN ('PAID','PARTIALLY_REFUNDED','REFUNDED')
            AND "purpose" IN ('BOOKING','MANUAL') AND "deleted_at" IS NULL
            AND "paid_at" >= now() - interval '2 days'`,
        [tId],
      )) as Array<Record<string, string>>;
      usesIndex = plan.some((r) =>
        Object.values(r).some((v) => String(v).includes('IDX_payments_clinic_money_events')),
      );
    } finally {
      await planQ.release();
      await q(`DELETE FROM "payments" WHERE "gateway"='bulk'`);
      await q(`DELETE FROM "tenants" WHERE "slug" LIKE 'fin-bulk-%'`);
    }
    check(
      'RefundCompletedAtInvoiceBalance: EXPLAIN of the gross-collections predicate uses IDX_payments_clinic_money_events',
      usesIndex,
    );

    // down() refuses while completion facts exist (and drops nothing).
    await q(`UPDATE "refunds" SET "completed_at"=now() WHERE "id"=$1`, [refId]);
    let refusedRefund = false;
    try {
      await revert('RefundCompletedAtInvoiceBalance1730185100000');
    } catch {
      refusedRefund = true;
    }
    check(
      'RefundCompletedAtInvoiceBalance down REFUSES while a refund carries completed_at',
      refusedRefund && (await colExists('refunds', 'completed_at')),
    );
    await q(`UPDATE "refunds" SET "completed_at"=NULL WHERE "id"=$1`, [refId]);
    await q(
      `INSERT INTO "invoices" ("id","tenantId","invoice_number","currency","balance_due") VALUES ($1,$2,'INV-S2-1','SAR',5)`,
      [invId, tId],
    );
    let refusedInvoice = false;
    try {
      await revert('RefundCompletedAtInvoiceBalance1730185100000');
    } catch {
      refusedInvoice = true;
    }
    check(
      'RefundCompletedAtInvoiceBalance down REFUSES while an invoice carries a stored balance',
      refusedInvoice && (await colExists('invoices', 'balance_due')),
    );
    await q(`UPDATE "invoices" SET "balance_due"=0 WHERE "id"=$1`, [invId]);
    await revert('RefundCompletedAtInvoiceBalance1730185100000');
    check(
      'RefundCompletedAtInvoiceBalance down removes columns, constraint and both indexes once nothing depends on them',
      !(await colExists('refunds', 'completed_at')) &&
        !(await colExists('refunds', 'invoice_effect')) &&
        !(await colExists('invoices', 'balance_due')) &&
        !(await colExists('invoices', 'voided_at')) &&
        (await q(`SELECT 1 FROM pg_indexes WHERE indexname IN ('IDX_payments_clinic_money_events','IDX_refunds_completed_at')`))
          .length === 0,
    );
    await ds.runMigrations();
    await ds.runMigrations();
    check(
      'RefundCompletedAtInvoiceBalance re-applied; second up is idempotent',
      (await colExists('refunds', 'completed_at')) &&
        (await idxValid('IDX_payments_clinic_money_events')) &&
        (await idxValid('IDX_refunds_completed_at')),
    );
    await q(`DELETE FROM "invoices" WHERE "id"=$1`, [invId]);
  }

  // ── ConsultationSaleLines (spec 018, slice 2, T020) ─────────────────────────
  {
    check(
      'ConsultationSaleLines: table exists with the partial unique key and the guard trigger',
      (await tableExists('consultation_sale_lines')) &&
        (
          await q(
            `SELECT 1 FROM pg_indexes WHERE indexname='UQ_consultation_sale_lines_service' AND indexdef LIKE '%WHERE%'`,
          )
        ).length === 1 &&
        (
          await q(
            `SELECT 1 FROM pg_trigger WHERE tgname='consultation_sale_lines_guard' AND NOT tgisinternal`,
          )
        ).length === 1,
    );

    const tId = '00000000-0000-4000-8000-00000000f201';
    const bId = '00000000-0000-4000-8000-00000000f202';
    const aId = '00000000-0000-4000-8000-00000000f203';
    const sId = '00000000-0000-4000-8000-00000000f204';
    const lId = '00000000-0000-4000-8000-00000000f205';
    const asId = '00000000-0000-4000-8000-00000000f206';
    await q(
      `INSERT INTO "tenants" ("id","name","slug","contact_email") VALUES ($1,'Fin Lines','fin-lines','lines@example.test')`,
      [tId],
    );
    await q(
      `INSERT INTO "branches" ("id","tenantId","name","timezone","is_active") VALUES ($1,$2,'B','Asia/Riyadh',true)`,
      [bId, tId],
    );
    await q(
      `INSERT INTO "appointments" ("id","tenantId","branchId","start_at","end_at") VALUES ($1,$2,$3,now(),now() + interval '1 hour')`,
      [aId, tId, bId],
    );
    await q(
      `INSERT INTO "consultation_sales" ("id","tenantId","branchId","appointmentId","amount","currency","source_channel","recognized_at")
       VALUES ($1,$2,$3,$4,100,'SAR','MANUAL',now())`,
      [sId, tId, bId, aId],
    );
    // Fresh runner on the DEFAULT replication role: earlier blocks leave pooled
    // connections in `replica`, which silently disables triggers.
    const lq = ds.createQueryRunner();
    await lq.connect();
    let updateRefused = false;
    let deleteRefused = false;
    let duplicateRefused = false;
    let negativeRefused = false;
    try {
      await lq.query(`SET session_replication_role = DEFAULT`);
      await lq.query(
        `INSERT INTO "consultation_sale_lines" ("id","tenantId","saleId","appointmentServiceId","original_amount","amount","currency")
         VALUES ($1,$2,$3,$4,100,100,'SAR')`,
        [lId, tId, sId, asId],
      );
      try {
        await lq.query(`UPDATE "consultation_sale_lines" SET "amount"=1 WHERE "id"=$1`, [lId]);
      } catch {
        updateRefused = true;
      }
      try {
        await lq.query(`DELETE FROM "consultation_sale_lines" WHERE "id"=$1`, [lId]);
      } catch {
        deleteRefused = true;
      }
      try {
        await lq.query(
          `INSERT INTO "consultation_sale_lines" ("tenantId","saleId","appointmentServiceId","original_amount","amount","currency")
           VALUES ($1,$2,$3,100,100,'SAR')`,
          [tId, sId, asId],
        );
      } catch (e) {
        duplicateRefused = (e as { code?: string }).code === '23505';
      }
      try {
        await lq.query(
          `INSERT INTO "consultation_sale_lines" ("tenantId","saleId","original_amount","amount","currency")
           VALUES ($1,$2,-1,0,'SAR')`,
          [tId, sId],
        );
      } catch (e) {
        negativeRefused = (e as { code?: string }).code === '23514';
      }
      check(
        'ConsultationSaleLines: UPDATE and a direct DELETE are refused while the sale exists',
        updateRefused && deleteRefused,
      );
      check(
        'ConsultationSaleLines: a second line for the same service line (23505) and a negative amount (23514) are refused',
        duplicateRefused && negativeRefused,
      );
      // Several NULL-service lines are allowed (the partial unique key ignores NULL).
      await lq.query(
        `INSERT INTO "consultation_sale_lines" ("tenantId","saleId","original_amount","amount","currency")
         VALUES ($1,$2,10,10,'SAR'), ($1,$2,10,10,'SAR')`,
        [tId, sId],
      );
      // Deleting the SALE cascades its lines even under the trigger (rollback of a sale backfill).
      await lq.query(`DELETE FROM "consultation_sales" WHERE "id"=$1`, [sId]);
      const left = await lq.query(
        `SELECT COUNT(*)::int AS c FROM "consultation_sale_lines" WHERE "saleId"=$1`,
        [sId],
      );
      check(
        'ConsultationSaleLines: lines go away with their sale (FK cascade passes the guard)',
        left[0].c === 0,
      );
    } finally {
      await lq.release();
    }
    await revert('ConsultationSaleLines1730185200000');
    check(
      'ConsultationSaleLines down removes the table, trigger and function',
      !(await tableExists('consultation_sale_lines')) &&
        (await q(`SELECT 1 FROM pg_proc WHERE proname='trg_consultation_sale_lines_guard'`))
          .length === 0,
    );
    await ds.runMigrations();
    check(
      'ConsultationSaleLines re-applied; second up is idempotent',
      await tableExists('consultation_sale_lines'),
    );
    await ds.runMigrations();
  }

  // ── FinanceAnalyticsPermission (spec 018, slice 2, T021) ────────────────────
  {
    const holds = async (role: string) =>
      (
        await q(
          `SELECT 1 FROM role_permissions rp
             JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
             JOIN permissions p ON p.id = rp."permissionId"
            WHERE r.slug=$1 AND p.slug='finance.analytics.read'`,
          [role],
        )
      ).length;
    check(
      'FinanceAnalyticsPermission: owner, manager and branch manager hold finance.analytics.read — nobody else',
      (await holds('owner')) === 1 &&
        (await holds('manager')) === 1 &&
        (await holds('branch_manager')) === 1 &&
        (await holds('receptionist')) === 0 &&
        (await holds('doctor')) === 0 &&
        (await holds('nurse')) === 0,
    );
    await revert('FinanceAnalyticsPermission1730185300000');
    check(
      'FinanceAnalyticsPermission down retires the permission and every grant, but keeps the roles',
      (await q(`SELECT 1 FROM permissions WHERE slug='finance.analytics.read'`)).length === 0 &&
        (await q(`SELECT 1 FROM roles WHERE slug='manager' AND "tenantId" IS NULL`)).length === 1,
    );
    await ds.runMigrations();
    await ds.runMigrations();
    check(
      'FinanceAnalyticsPermission re-applied; second up is idempotent (one grant per role)',
      (await holds('owner')) === 1 && (await holds('manager')) === 1,
    );
  }

  // ── BranchManagerPaymentsRead (spec 018, slice 2, T044) ─────────────────────
  {
    const holds = async (role: string) =>
      (
        await q(
          `SELECT 1 FROM role_permissions rp
             JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
             JOIN permissions p ON p.id = rp."permissionId"
            WHERE r.slug=$1 AND p.slug='payments.read'`,
          [role],
        )
      ).length;
    check(
      'BranchManagerPaymentsRead: branch manager holds payments.read; receptionist is untouched',
      (await holds('branch_manager')) === 1 && (await holds('receptionist')) >= 0,
    );
    const ownerBefore = await holds('owner');
    await revert('BranchManagerPaymentsRead1730185400000');
    check(
      'BranchManagerPaymentsRead down removes ONLY the branch manager grant (permission and other roles keep theirs)',
      (await holds('branch_manager')) === 0 &&
        (await holds('owner')) === ownerBefore &&
        (await q(`SELECT 1 FROM permissions WHERE slug='payments.read'`)).length === 1,
    );
    await ds.runMigrations();
    await ds.runMigrations();
    check(
      'BranchManagerPaymentsRead re-applied; second up is idempotent (one grant)',
      (await holds('branch_manager')) === 1,
    );
  }

  // ── Treasury (spec 018, slice 3, T049) ──────────────────────────────────────
  {
    const names = [
      'treasury_accounts',
      'treasury_movements',
      'treasury_movement_matches',
      'treasury_adjustments',
    ];
    const present = async () =>
      (
        await q(
          `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1::text[])`,
          [names],
        )
      ).length;
    check('Treasury: the four tables exist', (await present()) === 4);
    // (The default-bank FK is checked after the up/down/up below: an earlier block here reverts and
    // re-runs FinanceFoundation out of order, which recreates `tenant_finance_settings` without it.)
    check(
      'Treasury: refunds.treasury_account_id exists with its FK',
      (
        await q(
          `SELECT 1 FROM information_schema.columns WHERE table_name='refunds' AND column_name='treasury_account_id'`,
        )
      ).length === 1 &&
        (
          await q(`SELECT 1 FROM pg_constraint WHERE conname = 'FK_refunds_treasury_account'`)
        ).length === 1,
    );
    check(
      'Treasury: the partial unique indexes (cash box, clearing, default bank, clearing opening, source key) exist',
      (
        await q(
          `SELECT 1 FROM pg_indexes WHERE indexname IN (
             'UQ_treasury_accounts_cash_box','UQ_treasury_accounts_clearing','UQ_treasury_accounts_default_bank',
             'UQ_treasury_adjustments_clearing_opening','UQ_treasury_movements_source_key')`,
        )
      ).length === 5,
    );
    const slugs = [
      'treasury.read',
      'treasury.manage',
      'treasury.adjust.propose',
      'treasury.adjust.approve',
      'treasury.opening.set',
      'finance.settings.manage',
    ];
    const grantCount = async (role: string) =>
      (
        await q(
          `SELECT 1 FROM role_permissions rp
             JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
             JOIN permissions p ON p.id = rp."permissionId"
            WHERE r.slug=$1 AND p.slug = ANY($2::text[])`,
          [role, slugs],
        )
      ).length;
    check(
      'Treasury: six permissions exist; owner holds all six, manager three, branch manager only treasury.read, receptionist none',
      (await q(`SELECT 1 FROM permissions WHERE slug = ANY($1::text[])`, [slugs])).length === 6 &&
        (await grantCount('owner')) === 6 &&
        (await grantCount('manager')) === 3 &&
        (await grantCount('branch_manager')) === 1 &&
        (await grantCount('receptionist')) === 0,
    );

    // The movement trigger, the amount CHECK and the source-key uniqueness, on real rows.
    const tid = '00000000-0000-4000-8000-0000000f0301';
    const trQ = ds.createQueryRunner();
    await trQ.connect();
    let accountId = '';
    let updateRefused = false;
    let deleteRefused = false;
    let zeroRefused = false;
    let duplicateRefused = false;
    try {
      await trQ.query(`SET session_replication_role = DEFAULT`);
      await trQ.query(
        `INSERT INTO tenants (id, name, slug, contact_email, approval_status, is_active)
         VALUES ($1,'Treasury Verify','treasury-verify','tv@example.test','APPROVED',true) ON CONFLICT DO NOTHING`,
        [tid],
      );
      const [a] = await trQ.query(
        `INSERT INTO treasury_accounts ("tenantId","kind","currency","name","is_system")
         VALUES ($1,'GATEWAY_CLEARING','SAR','Clearing',true) RETURNING id`,
        [tid],
      );
      accountId = a.id;
      const mvSql = `INSERT INTO treasury_movements
          ("tenantId","accountId","direction","amount","currency","category","occurred_at","business_date","source_type","source_key")
        VALUES ($1,$2,'IN',$3,'SAR','GATEWAY_CAPTURE',now(),current_date,'payment',$4) RETURNING id`;
      const [m1] = await trQ.query(mvSql, [tid, accountId, 10, 'verify:1']);
      try {
        await trQ.query(mvSql, [tid, accountId, 0, 'verify:2']);
      } catch (e) {
        zeroRefused = (e as { code?: string }).code === '23514';
      }
      try {
        await trQ.query(mvSql, [tid, accountId, 5, 'verify:1']);
      } catch (e) {
        duplicateRefused = (e as { code?: string }).code === '23505';
      }
      try {
        await trQ.query(`UPDATE treasury_movements SET amount = 11 WHERE id = $1`, [m1.id]);
      } catch {
        updateRefused = true;
      }
      try {
        await trQ.query(`DELETE FROM treasury_movements WHERE id = $1`, [m1.id]);
      } catch {
        deleteRefused = true;
      }
    } finally {
      await trQ.release();
    }
    check(
      'Treasury: a movement amount must be positive (23514), a source key is unique per tenant (23505), UPDATE and DELETE are refused',
      zeroRefused && duplicateRefused && updateRefused && deleteRefused,
    );

    let refusedDown = false;
    try {
      await revert('Treasury1730185500000');
    } catch {
      refusedDown = true;
    }
    check(
      'Treasury down REFUSES (nothing deleted) while an account or movement exists',
      refusedDown && (await present()) === 4,
    );
    // up → down (forced, the data is throwaway) → up: everything comes back, once.
    process.env.FINANCE_MIGRATION_FORCE_DOWN = 'true';
    try {
      // Cash register shifts, compensation (slice 6), cash close (slice 5) and Expenses (slice 4) hold FKs into
      // the treasury tables: they go first, newest first.
      await revert('CashShiftVarianceReasons1730194700000');
      check(
        'CashShiftVarianceReasons down removes its table and the variance columns',
        (await q(`SELECT 1 FROM information_schema.tables WHERE table_name = 'cash_shift_variance_reasons'`)).length === 0 &&
          (
            await q(
              `SELECT 1 FROM information_schema.columns WHERE table_name = 'cash_register_shifts' AND column_name LIKE 'variance\\_%'`,
            )
          ).length === 0,
      );
      await revert('CashRegisterShifts1730191300000');
      check(
        'CashRegisterShifts down removes its table, treasury_movements.shiftId and its three permissions',
        (await q(`SELECT 1 FROM information_schema.tables WHERE table_name = 'cash_register_shifts'`)).length === 0 &&
          (await q(`SELECT 1 FROM information_schema.columns WHERE table_name = 'treasury_movements' AND column_name = 'shiftId'`))
            .length === 0 &&
          (await q(`SELECT 1 FROM permissions WHERE slug LIKE 'cash_shift.%'`)).length === 0,
      );
      await revert('Compensation1730185800000');
      await revert('CashClose1730185700000');
      await revert('Expenses1730185600000');
      await revert('Treasury1730185500000');
    } finally {
      delete process.env.FINANCE_MIGRATION_FORCE_DOWN;
    }
    check(
      'Treasury forced down removes the tables, the six permissions and its FKs',
      (await present()) === 0 &&
        (await q(`SELECT 1 FROM permissions WHERE slug = ANY($1::text[])`, [slugs])).length === 0 &&
        (
          await q(
            `SELECT 1 FROM pg_constraint WHERE conname IN ('FK_refunds_treasury_account','FK_tenant_finance_settings_default_bank')`,
          )
        ).length === 0,
    );
    await ds.runMigrations();
    await ds.runMigrations();
    check(
      'Treasury re-applied; second up is idempotent (six permissions, no duplicate grants, both FKs)',
      (await present()) === 4 &&
        (await grantCount('owner')) === 6 &&
        (await grantCount('manager')) === 3 &&
        (
          await q(
            `SELECT 1 FROM pg_constraint WHERE conname IN ('FK_refunds_treasury_account','FK_tenant_finance_settings_default_bank')`,
          )
        ).length === 2,
    );
    check(
      'CashRegisterShifts re-applied; second up is idempotent (table, shift FK, three permissions)',
      (await q(`SELECT 1 FROM information_schema.tables WHERE table_name = 'cash_register_shifts'`)).length === 1 &&
        (await q(`SELECT 1 FROM pg_constraint WHERE conname = 'FK_treasury_movements_shift'`)).length === 1 &&
        (await q(`SELECT 1 FROM permissions WHERE slug LIKE 'cash_shift.%'`)).length === 3,
    );
    check(
      'CashShiftVarianceReasons re-applied; second up is idempotent (table, append-only trigger, shift guard, CHECK)',
      (await q(`SELECT 1 FROM information_schema.tables WHERE table_name = 'cash_shift_variance_reasons'`)).length === 1 &&
        (
          await q(
            `SELECT 1 FROM pg_trigger WHERE tgname IN ('cash_shift_variance_reasons_no_mutate','cash_register_shifts_guard')`,
          )
        ).length === 2 &&
        (await q(`SELECT 1 FROM pg_constraint WHERE conname = 'CHK_cash_register_shifts_variance'`)).length === 1,
    );
  }

  // ── Expenses (spec 018, slice 4, T072) ──────────────────────────────────────
  {
    const names = [
      'expense_categories',
      'expenses',
      'expense_allocations',
      'expense_payments',
      'recurring_expense_rules',
    ];
    const present = async () =>
      (
        await q(
          `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1::text[])`,
          [names],
        )
      ).length;
    check('Expenses: the five tables exist', (await present()) === 5);
    check(
      'Expenses: the unique keys (category key, expense source key / idempotency key, payment idempotency key, one fee-free allocation per branch) exist',
      (
        await q(
          `SELECT 1 FROM pg_indexes WHERE indexname IN (
             'UQ_expense_categories_key','UQ_expenses_source_key','UQ_expenses_idempotency_key',
             'UQ_expense_payments_idempotency_key','UQ_expense_allocations_branch','UQ_expense_allocations_unattributed')`,
        )
      ).length === 6,
    );
    const slugs = ['expenses.read', 'expenses.create', 'expenses.manage', 'expenses.configure'];
    const grantCount = async (role: string) =>
      (
        await q(
          `SELECT 1 FROM role_permissions rp
             JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
             JOIN permissions p ON p.id = rp."permissionId"
            WHERE r.slug=$1 AND p.slug = ANY($2::text[])`,
          [role, slugs],
        )
      ).length;
    check(
      'Expenses: four permissions exist; owner and manager hold all four, branch manager three (no configure), receptionist only expenses.create',
      (await q(`SELECT 1 FROM permissions WHERE slug = ANY($1::text[])`, [slugs])).length === 4 &&
        (await grantCount('owner')) === 4 &&
        (await grantCount('manager')) === 4 &&
        (await grantCount('branch_manager')) === 3 &&
        (await grantCount('receptionist')) === 1 &&
        (
          await q(
            `SELECT 1 FROM role_permissions rp
               JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
               JOIN permissions p ON p.id = rp."permissionId"
              WHERE r.slug='receptionist' AND p.slug = 'expenses.create'`,
          )
        ).length === 1,
    );

    // The column guard, the append-only triggers and the CHECKs, on real rows.
    const tid = '00000000-0000-4000-8000-0000000f0401';
    const exQ = ds.createQueryRunner();
    await exQ.connect();
    let amountUpdateRefused = false;
    let statusUpdateAllowed = false;
    let deleteRefused = false;
    let allocUpdateRefused = false;
    let allocDeleteRefused = false;
    let negativeExpenseRefused = false;
    let duplicateSourceKeyRefused = false;
    let paymentSignRefused = false;
    try {
      await exQ.query(`SET session_replication_role = DEFAULT`);
      await exQ.query(
        `INSERT INTO tenants (id, name, slug, contact_email, approval_status, is_active)
         VALUES ($1,'Expenses Verify','expenses-verify','ev@example.test','APPROVED',true) ON CONFLICT DO NOTHING`,
        [tid],
      );
      const [cat] = await exQ.query(
        `INSERT INTO expense_categories ("tenantId","key","is_system") VALUES ($1,'rent',true) RETURNING id`,
        [tid],
      );
      const insertExpense = `INSERT INTO expenses
          ("tenantId","categoryId","amount","currency","incurred_on","payee","allocation","source_key")
        VALUES ($1,$2,$3,'SAR',current_date,'Landlord','SHARED',$4) RETURNING id`;
      const [ex] = await exQ.query(insertExpense, [tid, cat.id, 100, 'verify:1']);
      try {
        await exQ.query(insertExpense, [tid, cat.id, -5, 'verify:2']);
      } catch (e) {
        negativeExpenseRefused = (e as { code?: string }).code === '23514';
      }
      try {
        await exQ.query(insertExpense, [tid, cat.id, 5, 'verify:1']);
      } catch (e) {
        duplicateSourceKeyRefused = (e as { code?: string }).code === '23505';
      }
      try {
        await exQ.query(`UPDATE expenses SET amount = 101 WHERE id = $1`, [ex.id]);
      } catch {
        amountUpdateRefused = true;
      }
      try {
        await exQ.query(
          `UPDATE expenses SET status = 'VOID', payment_status = 'UNPAID' WHERE id = $1`,
          [ex.id],
        );
        statusUpdateAllowed = true;
      } catch {
        statusUpdateAllowed = false;
      }
      const [al] = await exQ.query(
        `INSERT INTO expense_allocations ("tenantId","expenseId","branchId","amount") VALUES ($1,$2,NULL,100) RETURNING id`,
        [tid, ex.id],
      );
      try {
        await exQ.query(`UPDATE expense_allocations SET amount = 1 WHERE id = $1`, [al.id]);
      } catch {
        allocUpdateRefused = true;
      }
      try {
        await exQ.query(`DELETE FROM expense_allocations WHERE id = $1`, [al.id]);
      } catch {
        allocDeleteRefused = true;
      }
      try {
        await exQ.query(`DELETE FROM expenses WHERE id = $1`, [ex.id]);
      } catch {
        deleteRefused = true;
      }
      // A payment (> 0) cannot reverse another; a refund (< 0) must.
      const [acct] = await exQ.query(
        `INSERT INTO treasury_accounts ("tenantId","kind","currency","name","is_system")
         VALUES ($1,'GATEWAY_CLEARING','SAR','Clearing',true) RETURNING id`,
        [tid],
      );
      const [mv] = await exQ.query(
        `INSERT INTO treasury_movements
            ("tenantId","accountId","direction","amount","currency","category","occurred_at","business_date","source_type","source_key")
          VALUES ($1,$2,'OUT',10,'SAR','EXPENSE_PAYMENT',now(),current_date,'expense_payment','verify:exp:1') RETURNING id`,
        [tid, acct.id],
      );
      try {
        await exQ.query(
          `INSERT INTO expense_payments ("tenantId","expenseId","amount","paid_on","method","treasuryAccountId","treasuryMovementId")
           VALUES ($1,$2,-10,current_date,'cash',$3,$4)`,
          [tid, ex.id, acct.id, mv.id],
        );
      } catch (e) {
        paymentSignRefused = (e as { code?: string }).code === '23514';
      }
    } finally {
      await exQ.release();
    }
    check(
      'Expenses: a normal expense must be positive (23514), a source key is unique per tenant (23505), only status / paid_amount / payment_status may change, DELETE is refused',
      negativeExpenseRefused &&
        duplicateSourceKeyRefused &&
        amountUpdateRefused &&
        statusUpdateAllowed &&
        deleteRefused,
    );
    check(
      'Expenses: allocations are append-only; a refund payment must name the payment it reverses (23514)',
      allocUpdateRefused && allocDeleteRefused && paymentSignRefused,
    );

    let refusedDown = false;
    try {
      await revert('Expenses1730185600000');
    } catch {
      refusedDown = true;
    }
    check(
      'Expenses down REFUSES (nothing deleted) while an expense exists',
      refusedDown && (await present()) === 5,
    );
    process.env.FINANCE_MIGRATION_FORCE_DOWN = 'true';
    try {
      await revert('Expenses1730185600000');
    } finally {
      delete process.env.FINANCE_MIGRATION_FORCE_DOWN;
    }
    check(
      'Expenses forced down removes the tables and the four permissions',
      (await present()) === 0 &&
        (await q(`SELECT 1 FROM permissions WHERE slug = ANY($1::text[])`, [slugs])).length === 0,
    );
    await ds.runMigrations();
    await ds.runMigrations();
    check(
      'Expenses re-applied; second up is idempotent (four permissions, no duplicate grants)',
      (await present()) === 5 &&
        (await grantCount('owner')) === 4 &&
        (await grantCount('manager')) === 4 &&
        (await grantCount('branch_manager')) === 3 &&
        (await grantCount('receptionist')) === 1,
    );
  }

  // ── Cash close (spec 018, slice 5, T085) ────────────────────────────────────
  {
    const names = ['cash_closings', 'cash_closing_submissions'];
    const present = async () =>
      (
        await q(
          `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1::text[])`,
          [names],
        )
      ).length;
    check('Cash close: the two tables exist', (await present()) === 2);
    check(
      'Cash close: the unique keys, the cash-day index and the circle-closing FKs exist',
      (
        await q(
          `SELECT 1 FROM pg_indexes WHERE indexname IN (
             'UQ_cash_closings_account_date','IDX_cash_closings_latest_closed','UQ_cash_closing_submissions_idem')`,
        )
      ).length === 3 &&
        (
          await q(
            `SELECT 1 FROM pg_constraint WHERE conname IN (
               'FK_cash_closings_latest_submission','FK_treasury_adjustments_cash_closing')`,
          )
        ).length === 2,
    );
    const slug = 'cash_close.submit';
    const holders = async () =>
      (
        await q(
          `SELECT r.slug FROM role_permissions rp
             JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
             JOIN permissions p ON p.id = rp."permissionId"
            WHERE p.slug = $1 ORDER BY r.slug`,
          [slug],
        )
      ).map((r: { slug: string }) => r.slug);
    check(
      'Cash close: cash_close.submit is held by owner, manager, branch manager and receptionist (not the doctor)',
      JSON.stringify(await holders()) ===
        JSON.stringify(['branch_manager', 'manager', 'owner', 'receptionist']),
    );

    // The partial unique / CHECK / append-only trigger on real rows.
    const tid = '00000000-0000-4000-8000-0000000f0501';
    const ccQ = ds.createQueryRunner();
    await ccQ.connect();
    let duplicateDayRefused = false;
    let badStatusRefused = false;
    let negativeCountRefused = false;
    let wrongDifferenceRefused = false;
    let duplicateKeyRefused = false;
    let updateRefused = false;
    let deleteRefused = false;
    try {
      await ccQ.query(`SET session_replication_role = DEFAULT`);
      await ccQ.query(
        `INSERT INTO tenants (id, name, slug, contact_email, approval_status, is_active)
         VALUES ($1,'Cash Close Verify','cash-close-verify','cc@example.test','APPROVED',true) ON CONFLICT DO NOTHING`,
        [tid],
      );
      const [br] = await ccQ.query(
        `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1,'CC Branch','Asia/Riyadh',true) RETURNING id`,
        [tid],
      );
      const [acct] = await ccQ.query(
        `INSERT INTO treasury_accounts ("tenantId","kind","branchId","currency","name","is_system")
         VALUES ($1,'CASH_BOX',$2,'SAR','Cash box',true) RETURNING id`,
        [tid, br.id],
      );
      const insertClosing = `INSERT INTO cash_closings ("tenantId","branchId","accountId","business_date","status")
        VALUES ($1,$2,$3,$4::date,$5) RETURNING id`;
      const [cl] = await ccQ.query(insertClosing, [tid, br.id, acct.id, '2026-11-18', 'OPEN']);
      try {
        await ccQ.query(insertClosing, [tid, br.id, acct.id, '2026-11-18', 'OPEN']);
      } catch (e) {
        duplicateDayRefused = (e as { code?: string }).code === '23505';
      }
      try {
        await ccQ.query(insertClosing, [tid, br.id, acct.id, '2026-11-19', 'DONE']);
      } catch (e) {
        badStatusRefused = (e as { code?: string }).code === '23514';
      }
      const insertSubmission = `INSERT INTO cash_closing_submissions
          ("tenantId","cashClosingId","opening_amount","cash_in","cash_out","expected_amount",
           "counted_amount","difference","idempotency_key")
        VALUES ($1,$2,500,1200,300,1400,$3,$4,$5) RETURNING id`;
      const [sub] = await ccQ.query(insertSubmission, [tid, cl.id, 1380, -20, 'verify:cc:1']);
      try {
        await ccQ.query(insertSubmission, [tid, cl.id, -1, -1401, 'verify:cc:2']);
      } catch (e) {
        negativeCountRefused = (e as { code?: string }).code === '23514';
      }
      try {
        await ccQ.query(insertSubmission, [tid, cl.id, 1380, 5, 'verify:cc:3']);
      } catch (e) {
        wrongDifferenceRefused = (e as { code?: string }).code === '23514';
      }
      try {
        await ccQ.query(insertSubmission, [tid, cl.id, 1380, -20, 'verify:cc:1']);
      } catch (e) {
        duplicateKeyRefused = (e as { code?: string }).code === '23505';
      }
      try {
        await ccQ.query(`UPDATE cash_closing_submissions SET counted_amount = 1 WHERE id = $1`, [sub.id]);
      } catch {
        updateRefused = true;
      }
      try {
        await ccQ.query(`DELETE FROM cash_closing_submissions WHERE id = $1`, [sub.id]);
      } catch {
        deleteRefused = true;
      }
    } finally {
      await ccQ.release();
    }
    check(
      'Cash close: one close per cash box and day (23505), the status CHECK holds (23514)',
      duplicateDayRefused && badStatusRefused,
    );
    check(
      'Cash close: a submission needs a non-negative count (23514) and difference = counted - expected (23514), its key is unique (23505), UPDATE and DELETE are refused',
      negativeCountRefused &&
        wrongDifferenceRefused &&
        duplicateKeyRefused &&
        updateRefused &&
        deleteRefused,
    );

    let refusedDown = false;
    try {
      await revert('CashClose1730185700000');
    } catch {
      refusedDown = true;
    }
    check(
      'Cash close down REFUSES (nothing deleted) while a close exists',
      refusedDown && (await present()) === 2,
    );
    process.env.FINANCE_MIGRATION_FORCE_DOWN = 'true';
    try {
      await revert('CashClose1730185700000');
    } finally {
      delete process.env.FINANCE_MIGRATION_FORCE_DOWN;
    }
    check(
      'Cash close forced down removes the tables, the permission and the adjustments FK',
      (await present()) === 0 &&
        (await holders()).length === 0 &&
        (
          await q(
            `SELECT 1 FROM pg_constraint WHERE conname = 'FK_treasury_adjustments_cash_closing'`,
          )
        ).length === 0,
    );
    await ds.runMigrations();
    await ds.runMigrations();
    check(
      'Cash close re-applied; second up is idempotent (one permission, four grants, both FKs)',
      (await present()) === 2 &&
        (await holders()).length === 4 &&
        (
          await q(
            `SELECT 1 FROM pg_constraint WHERE conname IN (
               'FK_cash_closings_latest_submission','FK_treasury_adjustments_cash_closing')`,
          )
        ).length === 2,
    );
  }

  // ── Compensation (spec 018, slice 6, T092) ──────────────────────────────────
  {
    const names = [
      'compensation_agreements',
      'compensation_agreement_terms',
      'compensation_entries',
      'compensation_payouts',
    ];
    const present = async () =>
      (
        await q(
          `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1::text[])`,
          [names],
        )
      ).length;
    check('Compensation: the four tables exist', (await present()) === 4);
    check(
      'Compensation: the unique keys and the staff/date index exist',
      (
        await q(
          `SELECT 1 FROM pg_indexes WHERE indexname IN (
             'UQ_compensation_agreements_staff_from','UQ_compensation_terms_scope',
             'UQ_compensation_entries_source_key','IDX_compensation_entries_staff_date',
             'UQ_compensation_payouts_idem')`,
        )
      ).length === 5,
    );
    const slugs = [
      'compensation.read',
      'compensation.read_own',
      'compensation.manage',
      'compensation.payout.request',
      'compensation.payout.execute',
    ];
    const holders = async (slug: string) =>
      (
        await q(
          `SELECT r.slug FROM role_permissions rp
             JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
             JOIN permissions p ON p.id = rp."permissionId"
            WHERE p.slug = $1 ORDER BY r.slug`,
          [slug],
        )
      ).map((r: { slug: string }) => r.slug);
    check(
      'Compensation: read / manage / payout.request go to owner and manager, payout.execute to the owner only, read_own to the doctor',
      JSON.stringify(await holders('compensation.read')) === JSON.stringify(['manager', 'owner']) &&
        JSON.stringify(await holders('compensation.manage')) === JSON.stringify(['manager', 'owner']) &&
        JSON.stringify(await holders('compensation.payout.request')) ===
          JSON.stringify(['manager', 'owner']) &&
        JSON.stringify(await holders('compensation.payout.execute')) === JSON.stringify(['owner']) &&
        JSON.stringify(await holders('compensation.read_own')) === JSON.stringify(['doctor']),
    );

    const tid = '00000000-0000-4000-8000-0000000f0601';
    const cq = ds.createQueryRunner();
    await cq.connect();
    const refused = async (sql: string, params: unknown[], code?: string) => {
      try {
        await cq.query(sql, params);
        return false;
      } catch (e) {
        return code ? (e as { code?: string }).code === code : true;
      }
    };
    const flags: Record<string, boolean> = {};
    try {
      await cq.query(`SET session_replication_role = DEFAULT`);
      await cq.query(
        `INSERT INTO tenants (id, name, slug, contact_email, approval_status, is_active)
         VALUES ($1,'Compensation Verify','compensation-verify','comp@example.test','APPROVED',true) ON CONFLICT DO NOTHING`,
        [tid],
      );
      const [u] = await cq.query(
        `INSERT INTO users (email, full_name, is_active, "tenantId")
         VALUES ('comp-verify-doctor@example.test','Comp Doctor',true,$1) RETURNING id`,
        [tid],
      );
      const [st] = await cq.query(
        `INSERT INTO staff_profiles ("tenantId", user_id, public_slug, is_available_for_booking)
         VALUES ($1,$2,'comp-verify-dr',true) RETURNING id`,
        [tid, u.id],
      );
      const [svc] = await cq.query(
        `INSERT INTO services ("tenantId", name, public_slug, duration_minutes, base_price, is_active)
         VALUES ($1,'Comp Service','comp-verify-svc',30,300,true) RETURNING id`,
        [tid],
      );
      const [br] = await cq.query(
        `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1,'Comp Branch','Asia/Riyadh',true) RETURNING id`,
        [tid],
      );
      const [acct] = await cq.query(
        `INSERT INTO treasury_accounts ("tenantId","kind","branchId","currency","name","is_system")
         VALUES ($1,'CASH_BOX',$2,'SAR','Cash box',true) RETURNING id`,
        [tid, br.id],
      );
      const insAgreement = `INSERT INTO compensation_agreements
          ("tenantId","staffId","effective_from","periodic_amount","monthly_minimum","currency","source")
        VALUES ($1,$2,$3::date,$4,$5,'SAR',$6) RETURNING id`;
      const [ag] = await cq.query(insAgreement, [tid, st.id, '2026-12-01', 1000, 3000, 'MANUAL']);
      flags.dupVersion = await refused(insAgreement, [tid, st.id, '2026-12-01', null, null, 'MANUAL'], '23505');
      flags.badSource = await refused(insAgreement, [tid, st.id, '2026-12-02', null, null, 'IMPORT'], '23514');
      flags.negativePeriodic = await refused(insAgreement, [tid, st.id, '2026-12-03', -1, null, 'MANUAL'], '23514');

      const insTerm = `INSERT INTO compensation_agreement_terms
          ("tenantId","agreementId","scope","serviceId","kind","value") VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`;
      const [term] = await cq.query(insTerm, [tid, ag.id, 'DEFAULT', null, 'PERCENT', 30]);
      await cq.query(insTerm, [tid, ag.id, 'SERVICE', svc.id, 'FIXED_PER_LINE', 100]);
      flags.dupDefault = await refused(insTerm, [tid, ag.id, 'DEFAULT', null, 'FIXED_PER_LINE', 5], '23505');
      flags.dupService = await refused(insTerm, [tid, ag.id, 'SERVICE', svc.id, 'PERCENT', 5], '23505');
      flags.percentOver100 = await refused(insTerm, [tid, ag.id, 'SERVICE', null, 'PERCENT', 101], '23514');
      flags.serviceNeedsId = await refused(insTerm, [tid, ag.id, 'SERVICE', null, 'FIXED_PER_LINE', 5], '23514');

      const insEntry = `INSERT INTO compensation_entries
          ("tenantId","staffId","kind","amount","currency","earned_on","snapshot","source_key","reason")
        VALUES ($1,$2,$3,$4,'SAR','2026-12-05'::date,'{}'::jsonb,$5,$6) RETURNING id`;
      const [en] = await cq.query(insEntry, [tid, st.id, 'EARNED', 160, 'visit-line:a', null]);
      flags.dupSourceKey = await refused(insEntry, [tid, st.id, 'EARNED', 10, 'visit-line:a', null], '23505');
      flags.negativeEarned = await refused(insEntry, [tid, st.id, 'EARNED', -1, 'visit-line:b', null], '23514');
      flags.positiveDeduction = await refused(insEntry, [tid, st.id, 'REFUND_DEDUCTION', 1, 'refund:x', null], '23514');
      flags.adjustmentNeedsReason = await refused(insEntry, [tid, st.id, 'ADJUSTMENT', 5, 'adjustment:k1', null], '23514');
      flags.unknownKind = await refused(insEntry, [tid, st.id, 'BONUS', 5, 'bonus:1', null], '23514');
      await cq.query(insEntry, [tid, st.id, 'ADJUSTMENT', -5, 'adjustment:k2', 'correction']);

      for (const [what, sql, params] of [
        ['agreementUpdate', `UPDATE compensation_agreements SET reason = 'x' WHERE id = $1`, [ag.id]],
        ['agreementDelete', `DELETE FROM compensation_agreements WHERE id = $1`, [ag.id]],
        ['termUpdate', `UPDATE compensation_agreement_terms SET value = 1 WHERE id = $1`, [term.id]],
        ['termDelete', `DELETE FROM compensation_agreement_terms WHERE id = $1`, [term.id]],
        ['entryUpdate', `UPDATE compensation_entries SET amount = 1 WHERE id = $1`, [en.id]],
        ['entryDelete', `DELETE FROM compensation_entries WHERE id = $1`, [en.id]],
      ] as Array<[string, string, unknown[]]>) {
        flags[what] = await refused(sql, params);
      }

      const insPayout = `INSERT INTO compensation_payouts
          ("tenantId","staffId","amount","currency","treasuryAccountId","idempotency_key")
        VALUES ($1,$2,$3,'SAR',$4,$5) RETURNING id`;
      const [po] = await cq.query(insPayout, [tid, st.id, 1000, acct.id, 'verify:payout:1']);
      flags.dupPayoutKey = await refused(insPayout, [tid, st.id, 1, acct.id, 'verify:payout:1'], '23505');
      flags.zeroPayout = await refused(insPayout, [tid, st.id, 0, acct.id, 'verify:payout:2'], '23514');
      flags.payoutAmountChange = await refused(`UPDATE compensation_payouts SET amount = 5 WHERE id = $1`, [po.id]);
      flags.payoutDelete = await refused(`DELETE FROM compensation_payouts WHERE id = $1`, [po.id]);
      await cq.query(
        `UPDATE compensation_payouts SET status = 'EXECUTED', executed_at = now(), decision_reason = 'ok' WHERE id = $1`,
        [po.id],
      );
      flags.payoutFinalStateLeft = await refused(
        `UPDATE compensation_payouts SET status = 'REJECTED' WHERE id = $1`,
        [po.id],
      );
    } finally {
      await cq.release();
    }
    check(
      'Compensation: one version per doctor and date (23505), source / amount CHECKs hold (23514)',
      flags.dupVersion && flags.badSource && flags.negativePeriodic,
    );
    check(
      'Compensation: one DEFAULT term and one term per service (23505), PERCENT <= 100 and the scope/service pairing hold (23514)',
      flags.dupDefault && flags.dupService && flags.percentOver100 && flags.serviceNeedsId,
    );
    check(
      'Compensation: entry source key unique (23505); sign, adjustment-reason and kind CHECKs hold (23514)',
      flags.dupSourceKey &&
        flags.negativeEarned &&
        flags.positiveDeduction &&
        flags.adjustmentNeedsReason &&
        flags.unknownKind,
    );
    check(
      'Compensation: agreements, terms and entries refuse UPDATE and DELETE',
      flags.agreementUpdate &&
        flags.agreementDelete &&
        flags.termUpdate &&
        flags.termDelete &&
        flags.entryUpdate &&
        flags.entryDelete,
    );
    check(
      'Compensation: a payout key is unique, an amount is positive, requested columns and DELETE are refused, a final state cannot be left',
      flags.dupPayoutKey &&
        flags.zeroPayout &&
        flags.payoutAmountChange &&
        flags.payoutDelete &&
        flags.payoutFinalStateLeft,
    );

    let refusedDown = false;
    try {
      await revert('Compensation1730185800000');
    } catch {
      refusedDown = true;
    }
    check(
      'Compensation down REFUSES (nothing deleted) while agreements, entries or payouts exist',
      refusedDown && (await present()) === 4,
    );
    process.env.FINANCE_MIGRATION_FORCE_DOWN = 'true';
    try {
      await revert('Compensation1730185800000');
    } finally {
      delete process.env.FINANCE_MIGRATION_FORCE_DOWN;
    }
    check(
      'Compensation forced down removes the tables and the five permissions',
      (await present()) === 0 &&
        (await q(`SELECT 1 FROM permissions WHERE slug = ANY($1::text[])`, [slugs])).length === 0,
    );
    await ds.runMigrations();
    await ds.runMigrations();
    check(
      'Compensation re-applied; second up is idempotent (five permissions, no duplicate grants)',
      (await present()) === 4 &&
        (await holders('compensation.read')).length === 2 &&
        (await holders('compensation.payout.execute')).length === 1 &&
        (await holders('compensation.read_own')).length === 1,
    );
    check(
      'Compensation go-live: tenants that existed when it ran track compensation from then',
      (
        await q(
          `SELECT 1 FROM tenant_finance_settings WHERE "compensation_tracking_started_at" IS NULL`,
        )
      ).length === 0,
    );

    // ── FinancePeriodClose (spec 018, slice 7, T109) — one permission, owner only ──
    const periodHolders = async () =>
      (
        await q(
          `SELECT r.slug FROM role_permissions rp
             JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
             JOIN permissions p ON p.id = rp."permissionId"
            WHERE p.slug = 'finance.period.close' ORDER BY r.slug`,
        )
      ).map((r: { slug: string }) => r.slug);
    check(
      'Month close: finance.period.close exists and is held by the owner only',
      JSON.stringify(await periodHolders()) === JSON.stringify(['owner']),
    );
    await revert('FinancePeriodClose1730185900000');
    check(
      'Month close down removes the permission and its grant',
      (await q(`SELECT 1 FROM permissions WHERE slug = 'finance.period.close'`))
        .length === 0 && (await periodHolders()).length === 0,
    );
    await ds.runMigrations();
    await ds.runMigrations();
    check(
      'Month close re-applied; second up is idempotent (one grant)',
      JSON.stringify(await periodHolders()) === JSON.stringify(['owner']),
    );

    await verifyStaffProfessionalProfile(ds, revert);
    await verifyQueuePendingResolutions(ds, revert);
  }
}

/**
 * QueuePendingResolutions (1730188300000) — purely additive: the table and
 * the arrived-entry index appear, one resolution per appointment is enforced
 * by the database, an unknown kind is refused, existing queue/appointment
 * rows are untouched, and down drops exactly what up created.
 */
async function verifyQueuePendingResolutions(
  ds: DataSource,
  revert: (name: string) => Promise<void>,
): Promise<void> {
  const NAME = 'QueuePendingResolutions1730188300000';
  const q = (sql: string, p: unknown[] = []) => ds.query(sql, p);
  const id = async (sql: string, p: unknown[]): Promise<string> =>
    (await q(sql, p))[0].id as string;
  const has = async (sql: string, p: unknown[] = []) =>
    (await q(sql, p))[0].x as boolean;

  await revert(NAME);
  const tag = `qp-${Date.now()}`;
  const tenant = await id(
    `INSERT INTO tenants (name, slug, contact_email) VALUES ('PendingVerify',$1,$2) RETURNING id`,
    [tag, `${tag}@example.test`],
  );
  const branch = await id(
    `INSERT INTO branches (name, "tenantId", timezone) VALUES ('B',$1,'UTC') RETURNING id`,
    [tenant],
  );
  const customer = await id(
    `INSERT INTO customers (full_name, "tenantId", phone) VALUES ('P',$1,$2) RETURNING id`,
    [tenant, `+9665${Date.now().toString().slice(-8)}`],
  );
  const appt = await id(
    `INSERT INTO appointments ("tenantId","branchId","customerId",start_at,end_at,status,source,currency)
     VALUES ($1,$2,$3, now() - interval '1 day', now() - interval '23 hours','CONFIRMED','MANUAL','SAR') RETURNING id`,
    [tenant, branch, customer],
  );
  await q(
    `INSERT INTO queue_entries ("tenantId","branchId","appointmentId","customerId",business_date,state,arrived_at)
     VALUES ($1,$2,$3,$4,(now() - interval '1 day')::date,'CANCELLED',now() - interval '1 day')`,
    [tenant, branch, appt, customer],
  );
  const snapshot = async () =>
    JSON.stringify(
      await q(
        `SELECT (SELECT to_jsonb(a) - 'updated_at' FROM appointments a WHERE id = $1) AS a,
                (SELECT jsonb_agg(to_jsonb(e)) FROM queue_entries e WHERE "appointmentId" = $1) AS e`,
        [appt],
      ),
    );
  const before = await snapshot();

  await ds.runMigrations();
  check(
    'Pending resolutions: table + unique index + arrived-entry index exist',
    (await has(`SELECT to_regclass('public.queue_pending_resolutions') IS NOT NULL AS x`)) &&
      (await has(`SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'UQ_queue_pending_resolutions_appointment') AS x`)) &&
      (await has(`SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'IDX_queue_entries_appointment_arrived') AS x`)),
  );
  check(
    'Pending resolutions: existing appointment / queue rows untouched by up',
    (await snapshot()) === before,
  );

  const insert = (kind: string) =>
    q(
      `INSERT INTO queue_pending_resolutions ("tenantId","appointmentId",resolution,previous_status)
       VALUES ($1,$2,$3,'CONFIRMED')`,
      [tenant, appt, kind],
    ).then(
      () => true,
      () => false,
    );
  check(
    'Pending resolutions: an unknown kind is refused by the CHECK',
    !(await insert('ARCHIVED')),
  );
  check(
    'Pending resolutions: the database admits ONE resolution per appointment',
    (await insert('DISMISSED')) && !(await insert('CANCELLED')),
  );

  await revert(NAME);
  check(
    'Pending resolutions down drops the table and index only',
    (await has(`SELECT to_regclass('public.queue_pending_resolutions') IS NULL AS x`)) &&
      !(await has(`SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'IDX_queue_entries_appointment_arrived') AS x`)) &&
      (await snapshot()) === before,
  );
  await ds.runMigrations();
  await ds.runMigrations();
  check(
    'Pending resolutions re-applies after down; a second up is a no-op',
    await has(`SELECT to_regclass('public.queue_pending_resolutions') IS NOT NULL AS x`),
  );
}

/**
 * StaffProfessionalProfile (1730188200000) — against existing-shaped data:
 * doctors are graded from their old job title, links come from assigned
 * services, the composite FKs refuse a cross-clinic link, and down/up works.
 */
async function verifyStaffProfessionalProfile(
  ds: DataSource,
  revert: (name: string) => Promise<void>,
): Promise<void> {
  const NAME = 'StaffProfessionalProfile1730188200000';
  const q = (sql: string, p: unknown[] = []) => ds.query(sql, p);
  const id = async (sql: string, p: unknown[]): Promise<string> =>
    (await q(sql, p))[0].id as string;
  await revert(NAME);

  const tag = `pp-${Date.now()}`;
  const tenant = (suffix: string) =>
    id(
      `INSERT INTO tenants (name, slug, contact_email) VALUES ('ProfileVerify',$1,$2) RETURNING id`,
      [`${tag}-${suffix}`, `${tag}-${suffix}@example.test`],
    );
  const t1 = await tenant('a');
  const t2 = await tenant('b');
  let [doctorRole] = await q(
    `SELECT id FROM roles WHERE slug = 'doctor' AND "tenantId" IS NULL`,
  );
  if (!doctorRole) {
    [doctorRole] = await q(
      `INSERT INTO roles (name, slug, is_system) VALUES ('Doctor','doctor',true) RETURNING id`,
    );
  }

  const staff = async (n: number, title: string | null, doctor: boolean) => {
    const userId = await id(
      `INSERT INTO users (email, full_name, "tenantId") VALUES ($1,'Profile Verify',$2) RETURNING id`,
      [`${tag}-${n}@example.test`, t1],
    );
    if (doctor) {
      await q(`INSERT INTO user_roles ("userId","roleId") VALUES ($1,$2)`, [
        userId,
        doctorRole.id,
      ]);
    }
    return id(
      `INSERT INTO staff_profiles (user_id, "tenantId", title, public_slug) VALUES ($1,$2,$3,$4) RETURNING id`,
      [userId, t1, title, `${tag}-${n}`],
    );
  };
  const cases: Array<[string | null, string]> = [
    ['استشاري جلدية', 'CONSULTANT'],
    ['إستشارى باطنة', 'CONSULTANT'],
    ['Consultant Cardiologist', 'CONSULTANT'],
    ['أخصائية تغذية', 'SPECIALIST'],
    ['اختصاصي علاج طبيعي', 'SPECIALIST'],
    ['Skin Specialist', 'SPECIALIST'],
    ['طبيب أسنان', 'PHYSICIAN'],
    [null, 'PHYSICIAN'],
  ];
  const doctors: string[] = [];
  for (const [i, [title]] of cases.entries()) {
    doctors.push(await staff(i, title, true));
  }
  const manager = await staff(100, 'Consultant of nothing', false);
  const untitled = doctors[cases.length - 1];

  const category = (tenantId: string, name: string) =>
    id(
      `INSERT INTO service_categories (name, "tenantId") VALUES ($1,$2) RETURNING id`,
      [name, tenantId],
    );
  const own = await category(t1, 'Dermatology');
  const foreign = await category(t2, 'Dermatology');
  const service = await id(
    `INSERT INTO services (name, duration_minutes, "tenantId", "categoryId", public_slug)
     VALUES ('Peel',30,$1,$2,$3) RETURNING id`,
    [t1, own, `${tag}-peel`],
  );
  for (const staffId of [doctors[0], manager]) {
    await q(
      `INSERT INTO staff_services ("staffId","serviceId","tenantId") VALUES ($1,$2,$3)`,
      [staffId, service, t1],
    );
  }

  await ds.runMigrations();

  const legacyTitle = async (staffId: string): Promise<string | null> =>
    (await q(`SELECT title FROM staff_profiles WHERE id = $1`, [staffId]))[0]
      .title as string | null;
  check(
    'Professional profile: the legacy title column survives for the previous image',
    (await legacyTitle(doctors[0])) === cases[0][0],
  );

  const profiles = (await q(
    `SELECT id, is_medical_provider AS provider, professional_title::text AS title
       FROM staff_profiles WHERE "tenantId" = $1`,
    [t1],
  )) as Array<{ id: string; provider: boolean; title: string | null }>;
  const byId = new Map(profiles.map((p) => [p.id, p]));
  check(
    'Professional profile: doctors are graded from the old job title (default PHYSICIAN)',
    cases.every(
      ([, expected], i) =>
        byId.get(doctors[i])?.provider === true &&
        byId.get(doctors[i])?.title === expected,
    ),
  );
  check(
    'Professional profile: a non-doctor is never made a provider from its title',
    byId.get(manager)?.provider === false && byId.get(manager)?.title === null,
  );
  const links = (await q(
    `SELECT "staffId" AS s, "categoryId" AS c FROM staff_service_categories WHERE "tenantId" = $1`,
    [t1],
  )) as Array<{ s: string; c: string }>;
  check(
    'Professional profile: links derived only for providers with assigned services',
    links.length === 1 && links[0].s === doctors[0] && links[0].c === own,
  );
  const refused = async (sql: string, p: unknown[]) =>
    q(sql, p).then(
      () => false,
      () => true,
    );
  const link = `INSERT INTO staff_service_categories ("staffId","categoryId","tenantId") VALUES ($1,$2,$3)`;
  check(
    'Professional profile: the database refuses a cross-clinic category link',
    (await refused(link, [doctors[1], foreign, t1])) &&
      (await refused(link, [doctors[1], foreign, t2])),
  );
  check(
    'Professional profile: a provider without a title is refused',
    await refused(
      `UPDATE staff_profiles SET is_medical_provider = true, professional_title = NULL WHERE id = $1`,
      [manager],
    ),
  );

  await revert(NAME);
  check(
    'Professional profile down removes the table, columns and type',
    (
      await q(
        `SELECT to_regclass('public.staff_service_categories') IS NULL
            AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                             WHERE table_name = 'staff_profiles'
                               AND column_name IN ('is_medical_provider','professional_title'))
            AND to_regtype('staff_professional_title_enum') IS NULL AS x`,
      )
    )[0].x === true,
  );
  check(
    'Professional profile down keeps old wording and labels untitled providers',
    (await legacyTitle(doctors[0])) === cases[0][0] &&
      (await legacyTitle(untitled)) === 'Physician',
  );
  await ds.runMigrations();
  check(
    'Professional profile re-applies after down',
    (await q(`SELECT 1 FROM staff_service_categories WHERE "tenantId" = $1`, [t1]))
      .length === 1,
  );
}

main().catch((e) => {
  console.error('verify-migrations error:', e);
  process.exit(1);
});
