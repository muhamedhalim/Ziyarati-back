/**
 * OPERATIONAL script — calculates (and, with `--apply`, proposes) the opening balance of each
 * clinic's GATEWAY CLEARING account at treasury go-live (spec 018, OD-11, research R7, task
 * T057). Online captures made BEFORE go-live and paid out AFTER it would otherwise push clearing
 * negative, so the amount still waiting for its payout at go-live is calculated from recorded
 * payments, refunds and settlements:
 *
 *   captured clinic gateway payments before go-live
 *   − those whose payout was already PAID before go-live
 *   − refunds completed before go-live on the payments still waiting.
 *
 * SAFE BY DEFAULT: with no flag it is a DRY RUN that prints, per clinic and currency, the
 * amount and the figures behind it, and writes nothing. The report is a RELEASE GATE: review it
 * with the owner before `--apply`. `--apply` creates a PROPOSED `CLEARING_OPENING` adjustment
 * per clinic and currency (system proposer, so approving it is never a self-approval); nothing
 * reaches a balance until the Owner approves it in the Treasury tab.
 *
 *   npm run treasury:propose-clearing-openings                    # dry run, every clinic
 *   npm run treasury:propose-clearing-openings -- --tenant <uuid>
 *   npm run treasury:propose-clearing-openings -- --apply [--tenant <uuid>]
 *
 * Idempotent: a clinic that already has a PROPOSED or APPROVED opening for the currency is
 * reported and left alone. The same calculation backs `GET /treasury/clearing-openings`.
 * The connection comes from `DATABASE_URL`; CHECK THE TARGET before `--apply`.
 */
import 'dotenv/config';
import type { DataSource } from 'typeorm';

import { fromCents } from '../src/common/utils/money.util';
import { isSupportedFinanceCurrency } from '../src/modules/finance-periods/finance-currency';
import {
  createClearingOpeningProposal,
  proposeClearingOpening,
} from '../src/modules/treasury/treasury-openings';
import { SeedDataSource } from '../src/seed/data-source';

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export interface ProposeOptions {
  apply: boolean;
  tenant?: string;
}

export interface ProposeLine {
  tenantId: string;
  currency: string;
  amount: number;
  captured: number;
  paidOut: number;
  refunded: number;
  included: number;
  /** 'dry-run' | 'proposed' | 'already-proposed' | 'nothing-to-open' */
  outcome: string;
}

export async function proposeClearingOpenings(
  ds: DataSource,
  options: ProposeOptions,
  log: (line: string) => void = () => undefined,
): Promise<ProposeLine[]> {
  if (options.tenant !== undefined && !UUID_RE.test(options.tenant)) {
    throw new Error(`--tenant must be a uuid, got "${options.tenant}"`);
  }
  const tenants: Array<{ tenantId: string }> = await ds.query(
    `SELECT s."tenantId" FROM "tenant_finance_settings" s
      WHERE s."treasury_tracking_started_at" IS NOT NULL
        AND ($1::uuid IS NULL OR s."tenantId" = $1::uuid)
      ORDER BY s."tenantId"`,
    [options.tenant ?? null],
  );
  const lines: ProposeLine[] = [];
  for (const { tenantId } of tenants) {
    const currencies: Array<{ currency: string }> = await ds.query(
      `SELECT DISTINCT p."currency" FROM "payments" p
        WHERE p."tenantId" = $1 AND p."gateway" <> 'counter'
          AND p."purpose" IN ('BOOKING','MANUAL') AND p."deleted_at" IS NULL
          AND p."paid_at" IS NOT NULL`,
      [tenantId],
    );
    for (const { currency } of currencies) {
      const code = currency.trim().toUpperCase();
      if (!isSupportedFinanceCurrency(code)) continue;
      const calc = await proposeClearingOpening(ds.manager, tenantId, code);
      if (!calc || calc.amountCents <= 0) continue;
      let outcome = 'dry-run';
      if (options.apply) {
        const proposal = await ds.transaction((m) =>
          createClearingOpeningProposal(m, tenantId, code),
        );
        outcome = !proposal
          ? 'nothing-to-open'
          : proposal.created
            ? 'proposed'
            : 'already-proposed';
      }
      const line: ProposeLine = {
        tenantId,
        currency: code,
        amount: fromCents(calc.amountCents),
        captured: fromCents(calc.capturedCents),
        paidOut: fromCents(calc.paidOutCents),
        refunded: fromCents(calc.refundedCents),
        included: calc.includedPaymentIds.length,
        outcome,
      };
      lines.push(line);
      log(
        `${tenantId} ${code}: opening ${line.amount.toFixed(2)} ` +
          `(captured ${line.captured.toFixed(2)} − paid out ${line.paidOut.toFixed(2)} ` +
          `− refunded ${line.refunded.toFixed(2)}; ${line.included} payments) → ${outcome}`,
      );
    }
  }
  return lines;
}

function parseArgs(argv: string[]): ProposeOptions {
  const options: ProposeOptions = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--tenant') options.tenant = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const ds = await SeedDataSource.initialize();
  try {
    console.log(
      `Target database: ${ds.options.type}://${(ds.options as { host?: string }).host ?? '(url)'}/${
        (ds.options as { database?: string }).database ?? ''
      }`,
    );
    const [{ ok }] = await ds.query(
      `SELECT to_regclass('public.treasury_adjustments') IS NOT NULL AS ok`,
    );
    if (!ok) {
      console.log(
        'treasury_adjustments does not exist yet — migration 1730185500000 (Treasury) has not been applied.',
      );
      return;
    }
    console.log(
      `${options.apply ? 'APPLY' : 'DRY RUN'}${options.tenant ? ` for tenant ${options.tenant}` : ' for every clinic'}`,
    );
    const lines = await proposeClearingOpenings(ds, options, console.log);
    console.log(`\n${lines.length} clearing opening(s) calculated.`);
    if (!options.apply && lines.length > 0) {
      console.log(
        'Dry run: nothing written. Review the report with the owner, then re-run with --apply.',
      );
    }
  } finally {
    await ds.destroy();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
