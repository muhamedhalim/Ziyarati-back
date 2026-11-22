/**
 * OPERATIONAL script — re-derives every live invoice's collection state under the
 * Q2/OD-2 rule and stores the new `invoices.balance_due` (spec 018, research R4,
 * task T040). Until it has run, `balance_due` is 0 on history and the Invoices
 * tab, CRM financials and the receivables figures would under-report what is
 * owed. Run it right after the slice-2 deploy (runbook: docs/runbooks/finance-scripts.md).
 *
 * SAFE BY DEFAULT: with no flag it is a DRY RUN that lists every invoice whose
 * status, paid amount or balance WOULD change (id, number, before → after) and
 * writes nothing. Idempotent: a second `--apply` finds nothing left to change.
 *
 *   npm run invoices:rederive-balances                       # dry run, every clinic
 *   npm run invoices:rederive-balances -- --tenant <uuid>
 *   npm run invoices:rederive-balances -- --apply [--tenant <uuid>]
 *   npm run invoices:rederive-balances -- --reverse [--apply]  # ROLLBACK: the OLD rule
 *
 * `--apply` goes through `syncInvoiceBalance` — the one writer — one short
 * transaction PER INVOICE (batches of ≤ 200 are read together, never locked
 * together), so a long run never holds a lock across invoices. Because the writer
 * also adopts an unlinked booking payment of the same visit, a very small number
 * of invoices can end up different from what the dry run printed; the report's
 * "changed" count on the next dry run is the authority.
 *
 * `--reverse` recomputes with the PRE-Q2 rule (the one this release replaced) so
 * the previous release can be restored. It is the only place that rule still
 * exists, deliberately private to this script. It writes the old status and a
 * balance by the old rule; the old code never read `balance_due`.
 *
 * Legacy refunds (`refunds.invoice_effect` NULL) count as CREDIT (plan §11).
 * The connection comes from `DATABASE_URL` like every other script — CHECK THE
 * TARGET before `--apply`; never run it on production without sign-off.
 */
import 'dotenv/config';
import type { DataSource } from 'typeorm';

import { InvoicePaymentStatus, InvoiceStatus } from '../src/entities/enums';
import { fromCents, toCents } from '../src/common/utils/money.util';
import {
  deriveInvoiceCollection,
  syncInvoiceBalance,
} from '../src/modules/payments/invoice-collection';
import { CAPTURED_PAYMENT_STATUSES_SQL } from '../src/modules/payments/payment-status-sql';
import { SeedDataSource } from '../src/seed/data-source';

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Invoices read per page (each is then synced in its own transaction). */
export const INVOICE_BATCH = 200;
/** Changes kept in the returned result (the log lists all of them). */
const SAMPLE_LIMIT = 500;

export interface RederiveOptions {
  apply: boolean;
  /** Recompute with the pre-Q2 rule (rollback). */
  reverse?: boolean;
  tenant?: string;
}

export interface InvoiceState {
  status: InvoiceStatus;
  paymentStatus: InvoicePaymentStatus;
  /** Money still held, as stored in `paid_amount`. */
  paid: number;
  balanceDue: number;
}

export interface InvoiceChange {
  invoiceId: string;
  tenantId: string;
  number: string;
  before: InvoiceState;
  after: InvoiceState;
}

export interface RederiveResult {
  scanned: number;
  /** Invoices whose stored state differs from the derived one. */
  changed: number;
  /** Of those, invoices whose BALANCE changes. */
  balanceChanged: number;
  /** Rows actually written (0 on a dry run). */
  applied: number;
  changes: InvoiceChange[];
}

interface Row {
  id: string;
  tenantId: string;
  invoice_number: string;
  status: InvoiceStatus;
  payment_status: InvoicePaymentStatus;
  paid_amount: string;
  balance_due: string;
  total_amount: string;
  insured: boolean;
  paid: string;
  refunded: string;
  net: string;
  returned: string;
}

/** The pre-Q2 rule (rollback only): any refund makes the invoice (partly) refunded, owing nothing. */
export function legacyCollection(input: {
  totalCents: number;
  netCents: number;
  anyRefund: boolean;
  insured: boolean;
}): { paymentStatus: InvoicePaymentStatus; balanceDueCents: number } {
  const { totalCents, netCents, anyRefund, insured } = input;
  let paymentStatus: InvoicePaymentStatus;
  if (insured && netCents === 0 && !anyRefund) {
    paymentStatus = InvoicePaymentStatus.INSURANCE;
  } else if (netCents >= totalCents && !(anyRefund && netCents === 0)) {
    paymentStatus = InvoicePaymentStatus.PAID;
  } else if (anyRefund) {
    paymentStatus =
      netCents > 0
        ? InvoicePaymentStatus.PARTIALLY_REFUNDED
        : InvoicePaymentStatus.REFUNDED;
  } else {
    paymentStatus =
      netCents > 0
        ? InvoicePaymentStatus.PARTIALLY_PAID
        : InvoicePaymentStatus.UNPAID;
  }
  const owes =
    paymentStatus === InvoicePaymentStatus.UNPAID ||
    paymentStatus === InvoicePaymentStatus.PARTIALLY_PAID;
  return {
    paymentStatus,
    balanceDueCents: owes ? Math.max(totalCents - netCents, 0) : 0,
  };
}

/** `invoices.status` follows the collection state; VOID / DRAFT are never moved. */
function statusFor(
  current: InvoiceStatus,
  paymentStatus: InvoicePaymentStatus,
): InvoiceStatus {
  if (current === InvoiceStatus.VOID || current === InvoiceStatus.DRAFT) {
    return current;
  }
  return paymentStatus === InvoicePaymentStatus.PAID
    ? InvoiceStatus.PAID
    : paymentStatus === InvoicePaymentStatus.REFUNDED
      ? InvoiceStatus.REFUNDED
      : InvoiceStatus.OPEN;
}

/** The state an invoice row should have under the chosen rule. Pure; exported for the unit test. */
export function planInvoice(row: Row, reverse: boolean): InvoiceState {
  const totalCents = toCents(row.total_amount);
  const excluded =
    row.status === InvoiceStatus.VOID || row.status === InvoiceStatus.DRAFT;
  if (reverse) {
    const old = legacyCollection({
      totalCents,
      netCents: toCents(row.net),
      anyRefund: toCents(row.refunded) > 0,
      insured: row.insured,
    });
    return {
      status: statusFor(row.status, old.paymentStatus),
      paymentStatus: old.paymentStatus,
      paid: fromCents(toCents(row.net)),
      balanceDue: excluded ? 0 : fromCents(old.balanceDueCents),
    };
  }
  const next = deriveInvoiceCollection({
    totalCents,
    paidCents: toCents(row.paid),
    refundedCents: toCents(row.refunded),
    returnedCents: toCents(row.returned),
    insured: row.insured,
    excludedFromReceivables: excluded,
  });
  return {
    status: statusFor(row.status, next.paymentStatus),
    paymentStatus: next.paymentStatus,
    paid: fromCents(toCents(row.net)),
    balanceDue: fromCents(next.balanceDueCents),
  };
}

const same = (a: InvoiceState, b: InvoiceState): boolean =>
  a.status === b.status &&
  a.paymentStatus === b.paymentStatus &&
  toCents(a.paid) === toCents(b.paid) &&
  toCents(a.balanceDue) === toCents(b.balanceDue);

export async function rederiveInvoiceBalances(
  ds: DataSource,
  options: RederiveOptions,
  log: (line: string) => void = () => undefined,
): Promise<RederiveResult> {
  const { apply, tenant } = options;
  const reverse = options.reverse === true;
  if (tenant && !UUID_RE.test(tenant)) {
    throw new Error('--tenant must be a UUID');
  }
  const result: RederiveResult = {
    scanned: 0,
    changed: 0,
    balanceChanged: 0,
    applied: 0,
    changes: [],
  };

  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const params: unknown[] = tenant ? [after, tenant] : [after];
    const rows: Row[] = await ds.query(
      `SELECT i."id", i."tenantId", i."invoice_number", i."status", i."payment_status",
              i."paid_amount", i."balance_due", i."total_amount",
              (a."payment_status" = 'INSURANCE') AS insured,
              COALESCE(agg.paid, 0) AS paid, COALESCE(agg.refunded, 0) AS refunded,
              COALESCE(agg.net, 0) AS net, COALESCE(ret.returned, 0) AS returned
         FROM "invoices" i
         LEFT JOIN "appointments" a ON a."id" = i."appointmentId"
         LEFT JOIN LATERAL (
           SELECT SUM(p."amount") AS paid, SUM(p."refunded_amount") AS refunded,
                  SUM(GREATEST(p."amount" - p."refunded_amount", 0)) AS net
             FROM "payments" p
            WHERE p."invoiceId" = i."id" AND p."deleted_at" IS NULL
              AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})
         ) agg ON true
         LEFT JOIN LATERAL (
           SELECT SUM(r."amount") AS returned
             FROM "refunds" r JOIN "payments" rp ON rp."id" = r."paymentId"
            WHERE rp."invoiceId" = i."id" AND rp."deleted_at" IS NULL
              AND r."status" = 'SUCCEEDED' AND r."invoice_effect" = 'RETURN'
         ) ret ON true
        WHERE i."deleted_at" IS NULL AND i."id" > $1::uuid
          ${tenant ? `AND i."tenantId" = $2::uuid` : ''}
        ORDER BY i."id" LIMIT ${INVOICE_BATCH}`,
      params,
    );
    if (rows.length === 0) break;
    after = rows[rows.length - 1].id;

    for (const row of rows) {
      result.scanned += 1;
      const before: InvoiceState = {
        status: row.status,
        paymentStatus: row.payment_status,
        paid: fromCents(toCents(row.paid_amount)),
        balanceDue: fromCents(toCents(row.balance_due)),
      };
      const planned = planInvoice(row, reverse);
      if (same(before, planned)) continue;

      result.changed += 1;
      if (toCents(before.balanceDue) !== toCents(planned.balanceDue)) {
        result.balanceChanged += 1;
      }
      const change: InvoiceChange = {
        invoiceId: row.id,
        tenantId: row.tenantId,
        number: row.invoice_number,
        before,
        after: planned,
      };
      if (result.changes.length < SAMPLE_LIMIT) result.changes.push(change);
      log(
        `${row.tenantId} ${row.invoice_number} (${row.id}): ` +
          `${before.paymentStatus}/${before.status} paid ${before.paid} due ${before.balanceDue}` +
          ` → ${planned.paymentStatus}/${planned.status} paid ${planned.paid} due ${planned.balanceDue}`,
      );

      if (!apply) continue;
      if (reverse) {
        await ds.query(
          `UPDATE "invoices"
              SET "payment_status" = $3::text, "status" = $4, "paid_amount" = $5,
                  "balance_due" = $6,
                  "paid_at" = CASE WHEN $3::text = 'PAID' THEN COALESCE("paid_at", now()) ELSE NULL END
            WHERE "id" = $1 AND "tenantId" = $2`,
          [
            row.id,
            row.tenantId,
            planned.paymentStatus,
            planned.status,
            planned.paid,
            planned.balanceDue,
          ],
        );
      } else {
        await ds.transaction((m) =>
          syncInvoiceBalance(m, row.tenantId, row.id),
        );
      }
      result.applied += 1;
    }
  }
  return result;
}

function parseArgs(argv: string[]): RederiveOptions {
  const options: RederiveOptions = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--reverse') options.reverse = true;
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
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_name = 'invoices' AND column_name = 'balance_due') AS ok`,
    );
    if (!ok) {
      console.log(
        'invoices.balance_due does not exist on this database yet — migration ' +
          '1730185100000 (RefundCompletedAtInvoiceBalance) has not been applied.',
      );
      return;
    }
    console.log(
      `${options.apply ? 'APPLY' : 'DRY RUN'}${options.reverse ? ' (REVERSE: pre-Q2 rule)' : ''}` +
        `${options.tenant ? ` for tenant ${options.tenant}` : ' for every clinic'}`,
    );
    const result = await rederiveInvoiceBalances(ds, options, console.log);
    console.log(
      `\nscanned ${result.scanned} invoices; ${result.changed} change` +
        ` (${result.balanceChanged} balance); applied ${result.applied}`,
    );
    if (!options.apply && result.changed > 0) {
      console.log('Dry run: nothing written. Re-run with --apply to write.');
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
