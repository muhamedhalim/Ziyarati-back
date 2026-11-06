/**
 * OPERATIONAL script — backfills the Sales ledger (`consultation_sales`) for
 * consultations that STARTED before the ledger existed.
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
 * WHAT COUNTS AS "A CONSULTATION STARTED". Only hard evidence: an
 * `appointment_status_logs` row with status `IN_PROGRESS` — the row the queue's
 * "Start" has always written. Its own timestamp becomes `recognized_at` (the
 * ORIGINAL start time) and its `triggered_by` becomes `recognized_by_user_id`.
 *
 * WHAT IS DELIBERATELY NOT BACKFILLED
 *   - COMPLETED appointments with no IN_PROGRESS log (a booking can go
 *     CONFIRMED → COMPLETED directly): "completed" does not prove the
 *     consultation was started from the queue, and no start time exists to use.
 *     They are counted and reported, never invented.
 *   - Soft-deleted appointments.
 *   - Anything that already has a ledger row (never duplicates; never edits).
 *   Payment dates are never read.
 *
 * TIME. `appointment_status_logs.created_at` is a `timestamp WITHOUT time zone`
 * filled by the database's `now()`, i.e. wall-clock time in the DB session's
 * zone. The script reads it as UTC (the RDS / Docker default) and prints the
 * database's `TimeZone` setting, warning loudly if it is anything else — in
 * that case the original start times would be shifted and `--apply` must not be
 * run until that is understood.
 *
 * AMOUNT. `appointments.total_amount` as it stands today — the same server-side
 * snapshot the live writer uses. History of later re-pricing is not stored, so
 * for a booking edited AFTER it started the amount is its latest price. NULL → 0.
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

/** Appointments whose consultation demonstrably started and that have no ledger row yet. */
const CANDIDATES_SQL = (tenantFilter: string) => `
  WITH first_start AS (
    SELECT DISTINCT ON (l."appointmentId")
           l."appointmentId", l.created_at AT TIME ZONE 'UTC' AS started_at, l.triggered_by
      FROM appointment_status_logs l
     WHERE l.status = 'IN_PROGRESS'
     ORDER BY l."appointmentId", l.created_at ASC, l.id ASC
  )
  SELECT a.id AS appointment_id, a."tenantId", a."branchId", a."staffId",
         COALESCE(a.total_amount, 0) AS amount, a.currency, a.source,
         fs.started_at, fs.triggered_by
    FROM first_start fs
    JOIN appointments a ON a.id = fs."appointmentId"
   WHERE a.deleted_at IS NULL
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
    `Mode: ${rollback ? 'ROLLBACK' : 'BACKFILL'} — ${apply ? 'APPLY (writes)' : 'DRY RUN (no writes)'}`,
  );
  if (tenant) console.log(`Tenant: ${tenant}`);
  const [{ TimeZone: dbTz }] = await ds.query('SHOW timezone');
  console.log(`Database TimeZone: ${dbTz}`);
  if (!/^(UTC|Etc\/UTC|GMT|Etc\/GMT)$/i.test(dbTz)) {
    console.warn(
      `
!! WARNING: the database TimeZone is "${dbTz}", not UTC. Status-log timestamps are zone-less ` +
        `wall-clock values; this script reads them as UTC, so recognised dates could be shifted. ` +
        `Do NOT --apply until you have confirmed what zone the log rows were written in.
`,
    );
  }

  try {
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
      first: Date;
      last: Date;
    }[] = await ds.query(
      `SELECT "tenantId", currency, COUNT(*)::int AS n, SUM(amount)::text AS total,
              MIN(started_at) AS first, MAX(started_at) AS last
         FROM (${CANDIDATES_SQL(tenantFilter)}) c
        GROUP BY "tenantId", currency ORDER BY "tenantId", currency`,
      params,
    );
    const total = perTenant.reduce((s, r) => s + r.n, 0);
    console.log(
      `\nConsultations that started and have no sales row yet: ${total}`,
    );
    for (const r of perTenant) {
      console.log(
        `  tenant ${r.tenantId}  ${r.currency}  rows=${r.n}  amount=${r.total}  first=${new Date(r.first).toISOString()}  last=${new Date(r.last).toISOString()}`,
      );
    }

    const [skipped] = await ds.query(
      `SELECT COUNT(*)::int AS n
         FROM appointments a
        WHERE a.status = 'COMPLETED' AND a.deleted_at IS NULL ${tenantFilter}
          AND NOT EXISTS (SELECT 1 FROM appointment_status_logs l
                           WHERE l."appointmentId" = a.id AND l.status = 'IN_PROGRESS')
          AND NOT EXISTS (SELECT 1 FROM consultation_sales s
                           WHERE s."tenantId" = a."tenantId" AND s."appointmentId" = a.id)`,
      params,
    );
    console.log(
      `\nNOT backfilled (completed with no recorded consultation start — no reliable start time): ${skipped.n}`,
    );

    if (!apply) {
      console.log('\nDry run — nothing written. Re-run with --apply to write.');
      return;
    }

    const res = await ds.query(
      `INSERT INTO consultation_sales
         ("tenantId","branchId","appointmentId","staff_id","service_id","amount","currency",
          "source_channel","recognized_at","recognized_by_user_id","source","backfilled")
       SELECT c."tenantId", c."branchId", c.appointment_id, c."staffId",
              (SELECT CASE WHEN COUNT(*) = 1 THEN MIN(aps."serviceId"::text)::uuid END
                 FROM appointment_services aps WHERE aps."appointmentId" = c.appointment_id),
              c.amount, c.currency, c.source, c.started_at,
              CASE WHEN c.triggered_by ~ '${UUID_RE}' THEN c.triggered_by::uuid END,
              'CONSULTATION_STARTED', true
         FROM (${CANDIDATES_SQL(tenantFilter)}) c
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
