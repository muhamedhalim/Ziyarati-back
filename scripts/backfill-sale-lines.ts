/**
 * OPERATIONAL script — stores the per-service allocation (`consultation_sale_lines`)
 * of sales recognised BEFORE the table existed (spec 018, research R5, task T028).
 * Service-level sales and, later, doctor compensation read these lines; the live
 * writer (`recordSaleForCompletedVisit`) stores them for every new sale.
 *
 * SAFE BY DEFAULT: with no flag it is a DRY RUN. Nothing is written without
 * `--apply`. Idempotent: only sales with NO stored line are touched, so a second
 * `--apply` inserts 0 rows.
 *
 *   npm run sales:backfill-lines                     # dry run, every clinic
 *   npm run sales:backfill-lines -- --tenant <uuid>
 *   npm run sales:backfill-lines -- --apply [--tenant <uuid>]
 *
 * HOW. For each sale without lines the script reads the visit's
 * `appointment_services` rows (every row still present, in creation order — the
 * recorded evidence of what was sold) and spreads the sale amount over them with
 * `allocateVisitLines`, exactly as the live writer does, so the lines add up to
 * the sale amount EXACTLY. A sale whose visit has no service row left gets ONE
 * unattributed line (`serviceId` NULL) holding the whole amount.
 *
 * REPORTED (by case): sales with lines · sales with no service row ("unattributed")
 * · sales whose line prices no longer add up to the sale amount (allocation still
 * adds up to the sale, by design — the report lists them so nobody is surprised).
 *
 * Inserts are one multi-row INSERT per batch of ≤ 500 sales. The connection comes
 * from `DATABASE_URL` like every other script — CHECK THE TARGET before `--apply`;
 * never run it on production without sign-off.
 */
import 'dotenv/config';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../src/seed/data-source';
import { fromCents, toCents } from '../src/common/utils/money.util';
import { allocateVisitLines } from '../src/modules/consultation-sales/sale-line-allocation';

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Sales per INSERT statement. */
export const SALE_BATCH = 500;

export interface SaleLinesBackfillResult {
  /** Sales that had no stored line. */
  sales: number;
  withLines: number;
  unattributed: number;
  /** Sales whose service-line prices no longer add up to the sale amount. */
  priceMismatch: Array<{ saleId: string; saleAmount: number; linesTotal: number }>;
  /** Line rows written (0 on a dry run). */
  inserted: number;
}

interface SaleRow {
  id: string;
  tenantId: string;
  appointmentId: string;
  amount: string;
  original_amount: string | null;
  currency: string;
}

interface ServiceLineRow {
  id: string;
  appointmentId: string;
  serviceId: string | null;
  price: string;
  original: string;
}

export async function backfillSaleLines(
  ds: DataSource,
  options: { apply: boolean; tenant?: string },
  log: (line: string) => void = () => undefined,
): Promise<SaleLinesBackfillResult> {
  const { apply, tenant } = options;
  if (tenant && !UUID_RE.test(tenant)) throw new Error('--tenant must be a UUID');
  const tenantSql = tenant ? `AND s."tenantId" = $3` : '';
  const result: SaleLinesBackfillResult = {
    sales: 0,
    withLines: 0,
    unattributed: 0,
    priceMismatch: [],
    inserted: 0,
  };

  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const sales: SaleRow[] = await ds.query(
      `SELECT s."id", s."tenantId", s."appointmentId", s."amount", s."original_amount", s."currency"
         FROM consultation_sales s
        WHERE s."id" > $1::uuid
          AND NOT EXISTS (SELECT 1 FROM consultation_sale_lines l WHERE l."saleId" = s."id")
          ${tenantSql}
        ORDER BY s."id" LIMIT $2`,
      tenant ? [after, SALE_BATCH, tenant] : [after, SALE_BATCH],
    );
    if (sales.length === 0) break;
    after = sales[sales.length - 1].id;

    const lines: ServiceLineRow[] = await ds.query(
      `SELECT aps."id", aps."appointmentId", aps."serviceId", aps."price",
              COALESCE(aps."original_price", aps."price") AS original
         FROM appointment_services aps
        WHERE aps."appointmentId" = ANY($1::uuid[])
        ORDER BY aps."created_at", aps."id"`,
      [sales.map((s) => s.appointmentId)],
    );
    const linesBy = new Map<string, ServiceLineRow[]>();
    for (const l of lines) {
      linesBy.set(l.appointmentId, [...(linesBy.get(l.appointmentId) ?? []), l]);
    }

    const rows: Array<{
      tenantId: string;
      saleId: string;
      appointmentServiceId: string | null;
      serviceId: string | null;
      original: number;
      cents: number;
      currency: string;
    }> = [];
    for (const sale of sales) {
      result.sales++;
      const own = linesBy.get(sale.appointmentId) ?? [];
      const amountCents = toCents(sale.amount);
      if (own.length === 0) {
        result.unattributed++;
        rows.push({
          tenantId: sale.tenantId,
          saleId: sale.id,
          appointmentServiceId: null,
          serviceId: null,
          original: toCents(sale.original_amount ?? sale.amount),
          cents: amountCents,
          currency: sale.currency,
        });
        continue;
      }
      result.withLines++;
      const linesTotal = own.reduce((a, l) => a + toCents(l.price), 0);
      if (linesTotal !== amountCents) {
        result.priceMismatch.push({
          saleId: sale.id,
          saleAmount: fromCents(amountCents),
          linesTotal: fromCents(linesTotal),
        });
      }
      const shares = allocateVisitLines(
        amountCents,
        own.map((l) => ({ priceCents: toCents(l.price) })),
      );
      own.forEach((l, i) =>
        rows.push({
          tenantId: sale.tenantId,
          saleId: sale.id,
          appointmentServiceId: l.id,
          serviceId: l.serviceId,
          original: toCents(l.original),
          cents: shares[i],
          currency: sale.currency,
        }),
      );
    }

    if (apply && rows.length > 0) {
      const params: unknown[] = [];
      const values = rows.map((r) => {
        params.push(
          r.tenantId,
          r.saleId,
          r.appointmentServiceId,
          r.serviceId,
          fromCents(r.original),
          fromCents(r.cents),
          r.currency,
        );
        const n = params.length;
        return `($${n - 6}, $${n - 5}, $${n - 4}, $${n - 3}, $${n - 2}, $${n - 1}, $${n})`;
      });
      const res = await ds.query(
        `INSERT INTO consultation_sale_lines
           ("tenantId", "saleId", "appointmentServiceId", "serviceId", "original_amount", "amount", "currency")
         VALUES ${values.join(', ')}
         ON CONFLICT ("tenantId", "appointmentServiceId") WHERE "appointmentServiceId" IS NOT NULL DO NOTHING
         RETURNING "id"`,
        params,
      );
      result.inserted += Array.isArray(res) ? res.length : rows.length;
    }
    log(`  … ${result.sales} sales examined`);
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
      `Mode: sale lines backfill — ${apply ? 'APPLY (writes)' : 'DRY RUN (no writes)'}`,
    );
    if (tenant) console.log(`Tenant: ${tenant}`);
    const [{ ok }] = await ds.query(
      `SELECT to_regclass('public.consultation_sale_lines') IS NOT NULL AS ok`,
    );
    if (!ok) {
      console.log(
        '\nconsultation_sale_lines does not exist on this database yet — migration ' +
          '1730185200000 (ConsultationSaleLines) has not been applied.',
      );
      return;
    }
    const r = await backfillSaleLines(ds, { apply, tenant }, console.log);
    console.log(
      `\nSales without stored lines: ${r.sales}` +
        `\n  allocated over their service lines:      ${r.withLines}` +
        `\n  no service row left (one unattributed line): ${r.unattributed}` +
        `\n  line prices no longer add up to the sale: ${r.priceMismatch.length}`,
    );
    for (const m of r.priceMismatch.slice(0, 50)) {
      console.log(`    sale ${m.saleId}: sale ${m.saleAmount} vs lines ${m.linesTotal}`);
    }
    if (r.priceMismatch.length > 50) {
      console.log(`    … and ${r.priceMismatch.length - 50} more`);
    }
    if (apply) console.log(`\nInserted: ${r.inserted} line(s). A second --apply inserts 0.`);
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
