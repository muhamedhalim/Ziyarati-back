/**
 * Spec 018, T025 — every clinic collected-revenue consumer equals the ONE
 * authority (`payments/collected-revenue.sql`) on the finance oracle, and no
 * second copy of the sum survives (R2). Also the regression diff (S10): moving
 * the consumers to the authority changes a figure only for a refund completed in
 * a LATER period than its payment.
 *
 * Needs a migrated, RBAC-seeded Postgres via `SeedDataSource` (`DATABASE_URL`).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { infraUnavailable } from '../../../test/utils/require-infra';
import {
  ORACLE,
  removeFinanceOracle,
  seedFinanceOracle,
} from '../../../test/fixtures/finance-oracle.seed';
import {
  EXPECTED,
  REPORTING_CURRENCY,
  REPORTING_TZ,
} from '../../../test/fixtures/finance-oracle.expected';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { AppointmentCancellation } from '../../entities/Calendar&Appointments/AppointmentCancellation';
import { Payment } from '../../entities/Payments/Payment';
import { Customer } from '../../entities/CRM/Customer';
import { AiMessage } from '../../entities/AI Agent/AiMessage';
import { Conversation } from '../../entities/Conversations/Conversation';
import { CustomerReview } from '../../entities/CRM/CustomerReview';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { ConsultationSalesService } from '../consultation-sales/consultation-sales.service';
import { queryCollectedRevenueNet } from '../payments/collected-revenue.sql';
import { AnalyticsAggregationService } from './analytics-aggregation.service';
import { dayRangeInZone, monthRangeInZone } from './analytics.constants';

describe('collected revenue — consumer parity — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let agg: AnalyticsAggregationService;
  let sales: ConsultationSalesService;

  const nov = () => monthRangeInZone('2026-11', REPORTING_TZ);
  const dec = () => monthRangeInZone('2026-12', REPORTING_TZ);
  const authority = (
    w: { start: Date; end: Date } | null,
    branchIds: string[] | null = null,
  ) =>
    queryCollectedRevenueNet(ds, {
      tenantId: ORACLE.tenantA,
      currency: REPORTING_CURRENCY,
      window: w,
      branchIds,
    });

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    const [roles] = await ds.query(
      `SELECT count(*)::int AS c FROM roles WHERE "tenantId" IS NULL AND slug = 'owner'`,
    );
    const [col] = await ds.query(
      `SELECT count(*)::int AS c FROM information_schema.columns
        WHERE table_name = 'refunds' AND column_name = 'invoice_effect'`,
    );
    if (!roles.c || !col.c) {
      infraUnavailable('Postgres migrated to RefundCompletedAtInvoiceBalance');
      return;
    }
    available = true;
    await removeFinanceOracle(ds);
    await seedFinanceOracle(ds);
    // The oracle clinic reports in SAR / Asia/Riyadh.
    await ds.query(
      `INSERT INTO tenant_settings (tenant_id, currency) VALUES ($1, 'SAR')
       ON CONFLICT (tenant_id) DO UPDATE SET currency = 'SAR'`,
      [ORACLE.tenantA],
    );
    const r = <T extends object>(e: new () => T) =>
      ds.getRepository(e as never) as never;
    agg = new AnalyticsAggregationService(
      r(Branch),
      r(Appointment),
      r(Payment),
      r(Customer),
      r(AiMessage),
      r(Conversation),
      r(CustomerReview),
      r(AppointmentServiceEntity),
      r(StaffProfile),
      r(AppointmentCancellation),
      r(TenantSetting),
    );
    sales = new ConsultationSalesService(ds);
  }, 120_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      if (available) await removeFinanceOracle(ds);
      await ds.destroy();
    }
  });

  const it_ = (name: string, fn: () => Promise<void>, timeout = 30_000) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      timeout,
    );

  it_('Sales service collected(): equals the authority for November, December and a branch', async () => {
    for (const w of [nov(), dec()]) {
      expect(
        await sales.collected(ORACLE.tenantA, undefined, REPORTING_CURRENCY, w),
      ).toBe(await authority(w));
    }
    expect(
      await sales.collected(
        ORACLE.tenantA,
        ORACLE.branch.riyadh,
        REPORTING_CURRENCY,
        nov(),
      ),
    ).toBe(await authority(nov(), [ORACLE.branch.riyadh]));
  });

  it_('monthly totals: November 150, December 250 — the same as the authority', async () => {
    const m = await agg.computeMonthTotalsBulk(
      ORACLE.tenantA,
      ['2026-11', '2026-12'],
      null,
      REPORTING_CURRENCY,
      REPORTING_TZ,
    );
    expect(m.get('2026-11')?.total_revenue).toBe(
      EXPECTED.november.collectedRevenue,
    );
    expect(m.get('2026-12')?.total_revenue).toBe(
      EXPECTED.december.collectedRevenue,
    );
    expect(m.get('2026-11')?.total_revenue).toBe(await authority(nov()));
  });

  it_('revenue trend: the days add up to the authority; the cross-month refund sits on its own day', async () => {
    const days = await agg.revenueTrend(
      ORACLE.tenantA,
      undefined,
      REPORTING_CURRENCY,
      dec().start,
      dec().end,
      REPORTING_TZ,
    );
    const byDay = Object.fromEntries(days.map((d) => [d.date, d.revenue]));
    expect(byDay['2026-12-02']).toBe(-20); // V1's refund, completed in December
    expect(days.reduce((a, d) => a + d.revenue, 0)).toBe(
      await authority(dec()),
    );
  });

  it_('daily report (branch/day): a refund counts on the day it completed', async () => {
    const refundDay = await agg.computeDailyMetrics(
      ORACLE.tenantA,
      ORACLE.branch.riyadh,
      '2026-11-05',
    );
    expect(refundDay.total_revenue).toBe(-50); // the 50 returned on 11-05, nothing collected that day
    const payDay = await agg.computeDailyMetrics(
      ORACLE.tenantA,
      ORACLE.branch.riyadh,
      '2026-11-03',
    );
    expect(payDay.total_revenue).toBe(200); // V1's payment on its own day, no longer netted back
    const range = dayRangeInZone('2026-11-03', REPORTING_TZ);
    expect(payDay.total_revenue).toBe(
      await authority(range, [ORACLE.branch.riyadh]),
    );
  });

  it_('dashboard all-time revenue equals the authority with no window', async () => {
    const kpis = Object.fromEntries(
      (await agg.computeDashboardKpis(ORACLE.tenantA)).map((k) => [
        k.metric_key,
        k.metric_value,
      ]),
    );
    expect(kpis.total_revenue).toBe(await authority(null));
    expect(kpis.total_revenue).toBe(400); // 500 collected − 100 refunded (USD excluded)
  });

  it_('staff performance revenue equals the authority per practitioner', async () => {
    const rows = await agg.computeStaffPerformance(ORACLE.tenantA, {
      from: '2026-11-01',
      to: '2026-12-31',
    });
    const total = rows.reduce((a, r) => a + r.revenue, 0);
    expect(total).toBe(
      await authority({ start: nov().start, end: dec().end }),
    );
  });

  it_('other-currency disclosure is the authority’s', async () => {
    expect(
      await agg.countOtherCurrencyRevenue(
        ORACLE.tenantA,
        undefined,
        REPORTING_CURRENCY,
        nov().start,
        nov().end,
      ),
    ).toEqual(EXPECTED.otherCurrencyNovember);
  });

  it_('regression diff (S10): a refund inside its payment’s period leaves the figure unchanged; only a LATER-period refund moves it', async () => {
    // Old rule: net per payment on the payment's day. New rule: collections − refunds by completion.
    // November alone (V1's payment 200, 50 refunded the same month): 150 either way.
    expect(await authority(nov())).toBe(150);
    // The 20 refunded in December used to reduce NOVEMBER (net 130); now it reduces December.
    expect(await authority(dec())).toBe(250);
    expect(
      (await authority(nov())) + (await authority(dec())),
    ).toBe(400); // identical all-time total under both rules
  });

  it('no second copy of the collected-revenue sum survives outside the authority (R2)', () => {
    const SRC = path.join(__dirname, '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (
          entry.name.endsWith('.ts') &&
          !entry.name.endsWith('.spec.ts')
        ) {
          const text = fs.readFileSync(full, 'utf8');
          // The per-payment net is a building block of syncInvoiceBalance and of the per-SALE
          // collection attribute — never summed per period for the clinic.
          if (
            /SUM\(\$\{NET_COLLECTED_SQL\}\)/.test(text) ||
            /COLLECTED_REVENUE_FROM_WHERE/.test(text)
          ) {
            offenders.push(path.relative(SRC, full));
          }
        }
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
  });
});
