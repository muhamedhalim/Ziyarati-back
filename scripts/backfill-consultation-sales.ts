/**
 * OPERATIONAL script — backfills the Sales ledger (`consultation_sales`) for
 * visits COMPLETED before the ledger was written live (decision D1,
 * 2026-11-08: a sale is recognised when a visit is completed).
 *
 * SAFE BY DEFAULT: with no flag it is a DRY RUN. It prints exactly what it would
 * write and changes nothing. Nothing is written without `--apply`.
 *
 *   # 1. See what would happen (read-only):
 *   npm run sales:backfill
 *   npm run sales:backfill -- --tenant <uuid>
 *
 *   # 2. Write it (idempotent — safe to re-run):
 *   npm run sales:backfill -- --apply [--tenant <uuid>]
 *
 *   # 3. Undo: removes ONLY rows this script wrote (`backfilled = true`):
 *   npm run sales:backfill -- --rollback            # dry run of the undo
 *   npm run sales:backfill -- --rollback --apply
 *
 * WHAT IS A SALE. Exactly what the live writer (`recordSaleForCompletedVisit`)
 * records: a non-deleted appointment in status COMPLETED, with a branch and a
 * positive `total_amount`, that has no ledger row yet. Insured visits ARE
 * sales (user decision 2026-11-08). Payments are never read.
 *
 * WHEN (recognized_at), first hard evidence wins:
 *   1. `appointments.completed_at` (timestamptz — exact);
 *   2. the first `appointment_status_logs` row with status COMPLETED (its
 *      `created_at` is a `timestamp WITHOUT time zone` written by the DB's
 *      `now()`; read as UTC — the DB TimeZone is printed and a non-UTC zone is
 *      flagged loudly).
 *   A completed visit with neither is NOT backfilled (no reliable date; never
 *   invented from `end_at`) — it is counted and reported.
 *
 * AMOUNT. `appointments.total_amount` as it stands — the server-side booking
 * snapshot the live writer uses (a completed visit can no longer be re-priced).
 * `original_amount` = sum of the lines' original prices (falls back to `price`).
 *
 * The connection comes from `DATABASE_URL` (or DB_* env) like every other
 * script. CHECK THE TARGET BEFORE `--apply`; this script never targets
 * production on its own and must not be run there without sign-off.
 */
import 'dotenv/config';
import { SeedDataSource } from '../src/seed/data-source';

const UUID_RE =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

/** Completed, positive-value visits without a ledger row, with their best completion evidence. */
const CANDIDATES_SQL = (tenantFilter: string) => `
  WITH first_completed AS (
    SELECT DISTINCT ON (l."appointmentId")
           l."appointmentId", l.created_at AT TIME ZONE 'UTC' AS logged_at, l.triggered_by
      FROM appointment_status_logs l
     WHERE l.status = 'COMPLETED'
     ORDER BY l."appointmentId", l.created_at ASC, l.id ASC
  )
  SELECT a.id AS appointment_id, a."tenantId", a."branchId", a."staffId",
         a.total_amount AS amount, a.currency, a.source, a.payment_status,
         COALESCE(a.completed_at, fc.logged_at) AS completed_at,
         CASE WHEN a.completed_at IS NOT NULL THEN 'completed_at'
              WHEN fc.logged_at IS NOT NULL THEN 'status_log'
         END AS evidence,
         fc.triggered_by
    FROM appointments a
    LEFT JOIN first_completed fc ON fc."appointmentId" = a.id
   WHERE a.status = 'COMPLETED'
     AND a.deleted_at IS NULL
     AND a."branchId" IS NOT NULL
     AND COALESCE(a.total_amount, 0) > 0
     ${tenantFilter}
     AND NOT EXISTS (
       SELECT 1 FROM consultation_sales s
        WHERE s."tenantId" = a."tenantId" AND s."appointmentId" = a.id
     )`;

async function main() {
  const apply = flag('apply');
  const rollback = flag('rollback');
  const tenant = arg('tenant');
  if (tenant && !new RegExp(UUID_RE).test(tenant)) {
    throw new Error('--tenant must be a UUID');
  }
  const params: unknown[] = tenant ? [tenant] : [];
  const tenantFilter = tenant ? `AND a."tenantId" = $1` : '';

  const ds = await SeedDataSource.initialize();
  const target = `${ds.options.type}://${
    (ds.options as { host?: string }).host ?? '(url)'
  }/${(ds.options as { database?: string }).database ?? ''}`;
  console.log(`Target database: ${target}`);
  console.log(
    `Mode: ${rollback ? 'ROLLBACK' : 'BACKFILL (sale = COMPLETED visit)'} — ${apply ? 'APPLY (writes)' : 'DRY RUN (no writes)'}`,
  );
  if (tenant) console.log(`Tenant: ${tenant}`);
  const [{ TimeZone: dbTz }] = await ds.query('SHOW timezone');
  console.log(`Database TimeZone: ${dbTz}`);
  const utc = /^(UTC|Etc\/UTC|GMT|Etc\/GMT)$/i.test(dbTz);
  if (!utc) {
    console.warn(
      `
!! WARNING: the database TimeZone is "${dbTz}", not UTC. Status-log timestamps are zone-less ` +
        `wall-clock values; this script reads them as UTC, so rows dated from a status log could be ` +
        `shifted. Rows dated from appointments.completed_at are exact. Do NOT --apply until confirmed.
`,
    );
  }

  try {
    const [{ ledger }] = await ds.query(
      `SELECT to_regclass('public.consultation_sales') IS NOT NULL AS ledger`,
    );
    if (!ledger) {
      console.log(
        '\nThe consultation_sales table does not exist on this database yet — migrations ' +
          '1730154000000 / 1730161000000 have not been applied. Nothing can be backfilled.',
      );
      return;
    }

    if (rollback) {
      const where = `backfilled = true ${tenant ? `AND "tenantId" = $1` : ''}`;
      const [{ n }] = await ds.query(
        `SELECT COUNT(*)::int AS n FROM consultation_sales WHERE ${where}`,
        params,
      );
      console.log(`Backfilled rows that would be removed: ${n}`);
      if (apply) {
        const res = await ds.query(
          `DELETE FROM consultation_sales WHERE ${where}`,
          params,
        );
        console.log(`Removed: ${Array.isArray(res) ? res[1] : n}`);
      } else {
        console.log('Dry run — nothing removed. Re-run with --apply.');
      }
      return;
    }

    const perTenant: {
      tenantId: string;
      currency: string;
      n: number;
      total: string;
      insured: number;
      from_log: number;
      first: Date;
      last: Date;
    }[] = await ds.query(
      `SELECT "tenantId", currency, COUNT(*)::int AS n, SUM(amount)::text AS total,
              COUNT(*) FILTER (WHERE payment_status = 'INSURANCE')::int AS insured,
              COUNT(*) FILTER (WHERE evidence = 'status_log')::int AS from_log,
              MIN(completed_at) AS first, MAX(completed_at) AS last
         FROM (${CANDIDATES_SQL(tenantFilter)}) c
        WHERE evidence IS NOT NULL
        GROUP BY "tenantId", currency ORDER BY "tenantId", currency`,
      params,
    );
    const total = perTenant.reduce((s, r) => s + r.n, 0);
    const fromLog = perTenant.reduce((s, r) => s + r.from_log, 0);
    console.log(`\nCompleted visits that would get a sales row: ${total}`);
    for (const r of perTenant) {
      console.log(
        `  tenant ${r.tenantId}  ${r.currency}  rows=${r.n}  amount=${r.total}  insured=${r.insured}` +
          `  dated-from-status-log=${r.from_log}  first=${new Date(r.first).toISOString()}  last=${new Date(r.last).toISOString()}`,
      );
    }
    if (fromLog > 0 && !utc) {
      console.warn(
        `!! ${fromLog} of these are dated from zone-less status logs (see WARNING above).`,
      );
    }

    const [skipped] = await ds.query(
      `SELECT COUNT(*)::int AS no_date
         FROM (${CANDIDATES_SQL(tenantFilter)}) c WHERE evidence IS NULL`,
      params,
    );
    const [ignored] = await ds.query(
      `SELECT COUNT(*) FILTER (WHERE COALESCE(a.total_amount, 0) <= 0)::int AS no_value,
              COUNT(*) FILTER (WHERE a."branchId" IS NULL)::int AS no_branch
         FROM appointments a
        WHERE a.status = 'COMPLETED' AND a.deleted_at IS NULL ${tenantFilter}`,
      params,
    );
    console.log(
      `\nNOT backfilled:` +
        `\n  completed with no completion date (no completed_at, no COMPLETED log): ${skipped.no_date}` +
        `\n  completed with no positive value (not a sale): ${ignored.no_value}` +
        `\n  completed with no branch: ${ignored.no_branch}`,
    );

    if (!apply) {
      console.log('\nDry run — nothing written. Re-run with --apply to write.');
      return;
    }

    const res = await ds.query(
      `INSERT INTO consultation_sales
         ("tenantId","branchId","appointmentId","staff_id","service_id","amount","original_amount",
          "currency","source_channel","recognized_at","recognized_by_user_id","source","backfilled")
       SELECT c."tenantId", c."branchId", c.appointment_id, c."staffId",
              (SELECT CASE WHEN COUNT(*) = 1 THEN MIN(aps."serviceId"::text)::uuid END
                 FROM appointment_services aps WHERE aps."appointmentId" = c.appointment_id),
              c.amount,
              (SELECT SUM(COALESCE(aps."original_price", aps."price"))
                 FROM appointment_services aps WHERE aps."appointmentId" = c.appointment_id),
              c.currency, c.source, c.completed_at,
              CASE WHEN c.triggered_by ~ '${UUID_RE}' THEN c.triggered_by::uuid END,
              'CONSULTATION_COMPLETED', true
         FROM (${CANDIDATES_SQL(tenantFilter)}) c
        WHERE c.evidence IS NOT NULL
       ON CONFLICT ("tenantId","appointmentId") DO NOTHING
       RETURNING id`,
      params,
    );
    console.log(`\nWritten: ${res.length} row(s) (backfilled = true).`);
  } finally {
    await ds.destroy();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
