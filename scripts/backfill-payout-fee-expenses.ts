/**
 * OPERATIONAL script — creates the payout-fee system expenses that are missing for
 * gateway payouts mirrored since treasury go-live (spec 018, FR-016, task T078).
 * A payout reaching PAID now writes its "payment processing fees" expense in the same
 * transaction as its treasury movements; payouts mirrored before the expenses slice
 * shipped have the fee MOVEMENT (`settlement:{id}:fee`) but no expense.
 *
 * SAFE BY DEFAULT: with no flag it is a DRY RUN that lists what it would create. Nothing is
 * written without `--apply`. Idempotent: the expense is keyed `payout:{settlement}:fee`, so a
 * second `--apply` creates 0 and a payout is never counted twice. The expense's payment is
 * LINKED to the existing fee movement — no treasury row is written.
 *
 *   npm run payout-fee-expenses:backfill                    # dry run, every clinic
 *   npm run payout-fee-expenses:backfill -- --tenant <uuid>
 *   npm run payout-fee-expenses:backfill -- --apply [--tenant <uuid>]
 *
 * The connection comes from `DATABASE_URL` like every other script — CHECK THE TARGET before
 * `--apply`; never run it on production without sign-off.
 */
import 'dotenv/config';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../src/seed/data-source';
import { recordPayoutFeeExpense } from '../src/modules/expenses/expense-system';

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export interface PayoutFeeBackfillResult {
  /** Fee movements with no expense yet. */
  missing: number;
  /** Expenses written (0 on a dry run). */
  created: number;
}

export async function backfillPayoutFeeExpenses(
  ds: DataSource,
  opts: { apply: boolean; tenant?: string },
  log: (line: string) => void = () => undefined,
): Promise<PayoutFeeBackfillResult> {
  if (opts.tenant && !UUID_RE.test(opts.tenant)) {
    throw new Error('--tenant must be a uuid');
  }
  const missing = (await ds.query(
    `SELECT s."id", s."tenantId", s."gross_amount", s."net_amount", s."currency", s."provider_payout_id"
       FROM "settlements" s
       JOIN "treasury_movements" mv
         ON mv."tenantId" = s."tenantId" AND mv."source_key" = 'settlement:' || s."id" || ':fee'
      WHERE s."status"::text = 'PAID'
        AND ($1::uuid IS NULL OR s."tenantId" = $1::uuid)
        AND NOT EXISTS (SELECT 1 FROM "expenses" e
                         WHERE e."tenantId" = s."tenantId" AND e."source_key" = 'payout:' || s."id" || ':fee')
      ORDER BY s."created_at", s."id"`,
    [opts.tenant ?? null],
  )) as Array<{
    id: string;
    tenantId: string;
    gross_amount: string;
    net_amount: string;
    currency: string;
    provider_payout_id: string | null;
  }>;
  log(`Payouts with a fee movement and no fee expense: ${missing.length}`);

  let created = 0;
  for (const s of missing) {
    const fee = Math.round((Number(s.gross_amount) - Number(s.net_amount)) * 100) / 100;
    log(`  settlement ${s.id}  tenant ${s.tenantId}  fee ${fee} ${s.currency.trim()}`);
    if (!opts.apply) continue;
    await ds.transaction(async (m) => {
      const paymentIds = s.provider_payout_id
        ? ((await m.query(
            `SELECT "id" FROM "payments" WHERE "tenantId" = $1 AND "provider_payout_id" = $2`,
            [s.tenantId, s.provider_payout_id],
          )) as Array<{ id: string }>).map((p) => p.id)
        : [];
      const r = await recordPayoutFeeExpense(m, {
        tenantId: s.tenantId,
        settlementId: s.id,
        paymentIds,
      });
      if (r?.created) created += 1;
    });
  }
  return { missing: missing.length, created };
}

async function main() {
  const i = process.argv.indexOf('--tenant');
  const tenant = i >= 0 ? process.argv[i + 1] : undefined;
  const apply = process.argv.includes('--apply');

  const ds = await SeedDataSource.initialize();
  try {
    const opts = ds.options as { host?: string; database?: string };
    console.log(`Target database: ${ds.options.type}://${opts.host ?? '(url)'}/${opts.database ?? ''}`);
    console.log(`Mode: payout-fee expenses — ${apply ? 'APPLY (writes)' : 'DRY RUN (no writes)'}`);
    const [{ ok }] = await ds.query(
      `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'expenses') AS ok`,
    );
    if (!ok) {
      console.log('\nexpenses does not exist on this database yet — migration 1730185600000 (Expenses) has not been applied.');
      return;
    }
    const r = await backfillPayoutFeeExpenses(ds, { apply, tenant }, console.log);
    if (apply) console.log(`\nCreated: ${r.created} expense(s). A second --apply creates 0.`);
    else console.log(`\nDry run: ${r.missing} expense(s) would be created. Re-run with --apply to write them.`);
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
