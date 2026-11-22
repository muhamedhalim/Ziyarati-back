/**
 * OPERATIONAL script — stamps `refunds.completed_at` on refunds that SUCCEEDED
 * before the column existed (spec 018, research R3, task T023). Financial
 * reports date a refund by when the money went back (Q1); without this a
 * historic refund falls back to `created_at` — the same fallback this script
 * writes, but with the real completion time wherever the ledger recorded it.
 *
 * SAFE BY DEFAULT: with no flag it is a DRY RUN that prints exactly what it would
 * write. Nothing is written without `--apply`. Idempotent: it only touches rows
 * whose `completed_at` is still NULL, so a second `--apply` changes 0 rows.
 *
 *   npm run refunds:backfill-completed-at                    # dry run, every clinic
 *   npm run refunds:backfill-completed-at -- --tenant <uuid>
 *   npm run refunds:backfill-completed-at -- --apply [--tenant <uuid>]
 *
 * EVIDENCE, in order:
 *   1. the earliest matching `transactions` ledger row — `type = 'refund'`,
 *      `status = 'succeeded'`, the same payment and the same amount, created at
 *      or after the refund's `created_at` — matched ONE-TO-ONE in creation order,
 *      so two refunds of an equal amount on one payment can never claim the same
 *      ledger row;
 *   2. otherwise `refunds.created_at` (the best available fact — disclosed, never
 *      invented). The report prints how many rows used it.
 * FAILED and PENDING refunds are not touched (they are not money events).
 *
 * `refunds.invoice_effect` is NOT backfilled: NULL means "legacy" and is treated
 * as CREDIT everywhere (plan §11), which keeps today's "a refund settles the
 * invoice" outcome for history.
 *
 * Processing is by payment (keyset), so every refund of a payment is matched
 * together; updates are one `UPDATE … FROM (VALUES …)` per batch of ≤ 1,000.
 * The connection comes from `DATABASE_URL` like every other script — CHECK THE
 * TARGET before `--apply`; never run it on production without sign-off.
 */
import 'dotenv/config';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../src/seed/data-source';
const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Refunds per UPDATE statement. */
export const UPDATE_BATCH = 1_000;
/** Payments read per page (a payment has a handful of refunds at most). */
const PAYMENT_PAGE = 500;

export interface RefundBackfillOptions {
  apply: boolean;
  tenant?: string;
}

export interface RefundBackfillResult {
  /** SUCCEEDED refunds with no `completed_at`. */
  candidates: number;
  /** Dated from a matching ledger row. */
  fromLedger: number;
  /** Dated from `created_at` (no matching ledger row). */
  fallback: number;
  /** Rows actually written (0 on a dry run). */
  updated: number;
}

interface RefundRow {
  id: string;
  paymentId: string;
  amount: string;
  created_at: Date;
}

interface LedgerRow {
  id: string;
  paymentId: string;
  amount: string;
  created_at: Date;
}

/**
 * Pure one-to-one matching of the refunds of ONE payment to its ledger rows.
 * Refunds are taken in creation order; each claims the earliest UNCLAIMED ledger
 * row with the same amount created at or after it. Exported for the unit test.
 */
export function matchRefundsToLedger(
  refunds: ReadonlyArray<RefundRow>,
  ledger: ReadonlyArray<LedgerRow>,
): Map<string, Date | null> {
  const byTime = (a: { created_at: Date; id: string }, b: typeof a) =>
    a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : 1);
  const claimed = new Set<string>();
  const out = new Map<string, Date | null>();
  for (const r of [...refunds].sort(byTime)) {
    const hit = [...ledger]
      .sort(byTime)
      .find(
        (l) =>
          !claimed.has(l.id) &&
          Number(l.amount) === Number(r.amount) &&
          l.created_at.getTime() >= r.created_at.getTime(),
      );
    if (hit) claimed.add(hit.id);
    out.set(r.id, hit ? hit.created_at : null);
  }
  return out;
}

export async function backfillRefundCompletedAt(
  ds: DataSource,
  options: RefundBackfillOptions,
  log: (line: string) => void = () => undefined,
): Promise<RefundBackfillResult> {
  const { apply, tenant } = options;
  if (tenant && !UUID_RE.test(tenant)) throw new Error('--tenant must be a UUID');
  const tenantSql = tenant ? `AND r."tenantId" = $2` : '';
  const result: RefundBackfillResult = {
    candidates: 0,
    fromLedger: 0,
    fallback: 0,
    updated: 0,
  };

  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const pageParams: unknown[] = tenant ? [after, tenant] : [after];
    const payments: Array<{ paymentId: string }> = await ds.query(
      `SELECT DISTINCT r."paymentId" AS "paymentId"
         FROM refunds r
        WHERE r."status" = 'SUCCEEDED' AND r."completed_at" IS NULL
          AND r."paymentId" > $1::uuid ${tenantSql}
        ORDER BY 1 LIMIT ${PAYMENT_PAGE}`,
      pageParams,
    );
    if (payments.length === 0) break;
    after = payments[payments.length - 1].paymentId;
    const ids = payments.map((p) => p.paymentId);

    const refunds: RefundRow[] = await ds.query(
      `SELECT r."id", r."paymentId", r."amount", r."created_at"
         FROM refunds r
        WHERE r."paymentId" = ANY($1::uuid[]) AND r."status" = 'SUCCEEDED'
          AND r."completed_at" IS NULL`,
      [ids],
    );
    const ledger: LedgerRow[] = await ds.query(
      `SELECT t."id", t."paymentId", t."amount", t."created_at"
         FROM transactions t
        WHERE t."paymentId" = ANY($1::uuid[]) AND t."type" = 'refund' AND t."status" = 'succeeded'`,
      [ids],
    );

    const refundsBy = new Map<string, RefundRow[]>();
    for (const r of refunds) {
      refundsBy.set(r.paymentId, [...(refundsBy.get(r.paymentId) ?? []), r]);
    }
    const ledgerBy = new Map<string, LedgerRow[]>();
    for (const l of ledger) {
      ledgerBy.set(l.paymentId, [...(ledgerBy.get(l.paymentId) ?? []), l]);
    }

    const updates: Array<{ id: string; at: Date }> = [];
    for (const [paymentId, rows] of refundsBy) {
      const matched = matchRefundsToLedger(rows, ledgerBy.get(paymentId) ?? []);
      for (const r of rows) {
        const at = matched.get(r.id);
        result.candidates++;
        if (at) result.fromLedger++;
        else result.fallback++;
        updates.push({ id: r.id, at: at ?? r.created_at });
      }
    }

    if (apply) {
      for (let i = 0; i < updates.length; i += UPDATE_BATCH) {
        const chunk = updates.slice(i, i + UPDATE_BATCH);
        const params: unknown[] = [];
        const values = chunk.map((u) => {
          params.push(u.id, u.at);
          return `($${params.length - 1}::uuid, $${params.length}::timestamptz)`;
        });
        // `completed_at IS NULL` again: a concurrent completion that stamped it wins.
        const res = await ds.query(
          `UPDATE refunds r SET "completed_at" = v.at
             FROM (VALUES ${values.join(', ')}) AS v(id, at)
            WHERE r."id" = v.id AND r."completed_at" IS NULL`,
          params,
        );
        result.updated += Array.isArray(res) ? Number(res[1]) : chunk.length;
      }
    }
    log(
      `  … ${result.candidates} refunds examined (${result.fromLedger} from the ledger, ${result.fallback} fallback)`,
    );
  }
  return result;
}

async function main() {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const apply = process.argv.includes('--apply');
  const tenant = arg('tenant');

  const ds = await SeedDataSource.initialize();
  try {
    const target = `${ds.options.type}://${(ds.options as { host?: string }).host ?? '(url)'}/${
      (ds.options as { database?: string }).database ?? ''
    }`;
    console.log(`Target database: ${target}`);
    console.log(
      `Mode: refund completed_at backfill — ${apply ? 'APPLY (writes)' : 'DRY RUN (no writes)'}`,
    );
    if (tenant) console.log(`Tenant: ${tenant}`);
    const [{ ok }] = await ds.query(
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_name = 'refunds' AND column_name = 'completed_at') AS ok`,
    );
    if (!ok) {
      console.log(
        '\nrefunds.completed_at does not exist on this database yet — migration ' +
          '1730185100000 (RefundCompletedAtInvoiceBalance) has not been applied.',
      );
      return;
    }
    const r = await backfillRefundCompletedAt(ds, { apply, tenant }, console.log);
    console.log(
      `\nSUCCEEDED refunds without completed_at: ${r.candidates}` +
        `\n  dated from a matching ledger row:       ${r.fromLedger}` +
        `\n  dated from refunds.created_at (fallback): ${r.fallback}`,
    );
    if (apply) console.log(`\nWritten: ${r.updated} row(s). A second --apply writes 0.`);
    else console.log('\nDry run — nothing written. Re-run with --apply to write.');
  } finally {
    await ds.destroy();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
