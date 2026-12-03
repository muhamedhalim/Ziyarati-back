/**
 * Real-Postgres cross-verification of the /platform/dashboard figures (2026-11-07).
 *
 * Every expected value below is computed by plain TypeScript from the fixture
 * arrays (`CLINIC_PAYMENTS`, `PLATFORM_PAYMENTS`, `INVOICES`, `REFUNDS`) — an
 * INDEPENDENT ORACLE that never reads back through the SQL under test.
 *
 * Isolation: all period fixtures live in March 2033, a window no real record
 * can occupy, so the platform-wide aggregates the dashboard computes reduce to
 * exactly these rows. The snapshot check uses a plan created here, so its
 * plan-mix row contains only this file's subscriptions.
 *
 * Covers: every payment status (PAID, PARTIALLY_REFUNDED, REFUNDED, FAILED,
 * PENDING), both half-open boundaries, the comparison window, refunds by
 * status, clinic vs platform purposes, subscription invoices by status, a
 * second currency, bucket count, series ≡ tile totals, and trials contributing
 * no contracted monthly value.
 *
 * Creates throwaway tenants and deletes everything it made in `afterAll`.
 * Requires the dev Postgres (`SeedDataSource`, default 127.0.0.1:5433).
 */
import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { TenantApprovalStatus } from '../../entities/enums';
import type { MonitoringService } from '../platform-monitoring/monitoring.service';
import type { SupportTicketService } from '../support-tickets/support-ticket.service';
import type { QueueService } from '../../queue/queue.service';
import {
  PlatformDashboardService,
  type DashboardSummary,
} from './platform-dashboard.service';

// Saudi calendar days: Riyadh midnight is 21:00Z the evening before.
const WINDOW = {
  from: '2033-02-28T21:00:00.000Z',
  to: '2033-03-07T21:00:00.000Z',
};
const PREV = {
  from: '2033-02-21T21:00:00.000Z',
  to: '2033-02-28T21:00:00.000Z',
};

type Tag = 'T1' | 'T2';
type Status = 'PAID' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'FAILED' | 'PENDING';

interface PayFx {
  key: string;
  tenant: Tag;
  amount: number;
  refunded: number;
  fee: number;
  status: Status;
  purpose: 'BOOKING' | 'MANUAL' | 'ADDON' | 'BILLING_UPGRADE';
  currency: string;
  paidAt: string | null;
  createdAt: string;
}

const CLINIC_PAYMENTS: PayFx[] = [
  // Exactly on `from` — inside the current window, outside the previous one.
  {
    key: 'edge-from',
    tenant: 'T1',
    amount: 25,
    refunded: 0,
    fee: 2.5,
    status: 'PAID',
    purpose: 'BOOKING',
    currency: 'SAR',
    paidAt: WINDOW.from,
    createdAt: WINDOW.from,
  },
  {
    key: 'paid',
    tenant: 'T1',
    amount: 100,
    refunded: 0,
    fee: 10,
    status: 'PAID',
    purpose: 'BOOKING',
    currency: 'SAR',
    paidAt: '2033-03-02T09:00:00.000Z',
    createdAt: '2033-03-02T09:00:00.000Z',
  },
  {
    key: 'part',
    tenant: 'T1',
    amount: 200,
    refunded: 50,
    fee: 20,
    status: 'PARTIALLY_REFUNDED',
    purpose: 'MANUAL',
    currency: 'SAR',
    paidAt: '2033-03-03T09:00:00.000Z',
    createdAt: '2033-03-03T09:00:00.000Z',
  },
  {
    key: 'full',
    tenant: 'T1',
    amount: 80,
    refunded: 80,
    fee: 8,
    status: 'REFUNDED',
    purpose: 'BOOKING',
    currency: 'SAR',
    paidAt: '2033-03-04T09:00:00.000Z',
    createdAt: '2033-03-04T09:00:00.000Z',
  },
  {
    key: 'failed',
    tenant: 'T1',
    amount: 60,
    refunded: 0,
    fee: 0,
    status: 'FAILED',
    purpose: 'BOOKING',
    currency: 'SAR',
    paidAt: null,
    createdAt: '2033-03-05T09:00:00.000Z',
  },
  {
    key: 'pending',
    tenant: 'T1',
    amount: 70,
    refunded: 0,
    fee: 0,
    status: 'PENDING',
    purpose: 'BOOKING',
    currency: 'SAR',
    paidAt: null,
    createdAt: '2033-03-05T10:00:00.000Z',
  },
  // Exactly on `to` — EXCLUDED (half-open).
  {
    key: 'edge-to',
    tenant: 'T1',
    amount: 30,
    refunded: 0,
    fee: 3,
    status: 'PAID',
    purpose: 'BOOKING',
    currency: 'SAR',
    paidAt: WINDOW.to,
    createdAt: WINDOW.to,
  },
  // Previous window.
  {
    key: 'prev',
    tenant: 'T1',
    amount: 40,
    refunded: 0,
    fee: 4,
    status: 'PAID',
    purpose: 'BOOKING',
    currency: 'SAR',
    paidAt: '2033-02-25T09:00:00.000Z',
    createdAt: '2033-02-25T09:00:00.000Z',
  },
];

/** What a clinic paid the PLATFORM — never part of any marketplace figure. */
const PLATFORM_PAYMENTS: PayFx[] = [
  {
    key: 'addon',
    tenant: 'T1',
    amount: 300,
    refunded: 0,
    fee: 0,
    status: 'PAID',
    purpose: 'ADDON',
    currency: 'SAR',
    paidAt: '2033-03-02T12:00:00.000Z',
    createdAt: '2033-03-02T12:00:00.000Z',
  },
  {
    key: 'upgrade-part',
    tenant: 'T1',
    amount: 100,
    refunded: 40,
    fee: 0,
    status: 'PARTIALLY_REFUNDED',
    purpose: 'BILLING_UPGRADE',
    currency: 'SAR',
    paidAt: '2033-03-06T12:00:00.000Z',
    createdAt: '2033-03-06T12:00:00.000Z',
  },
  {
    key: 'addon-failed',
    tenant: 'T1',
    amount: 999,
    refunded: 0,
    fee: 0,
    status: 'FAILED',
    purpose: 'ADDON',
    currency: 'SAR',
    paidAt: null,
    createdAt: '2033-03-06T13:00:00.000Z',
  },
];

interface InvoiceFx {
  tenant: Tag;
  amount: number;
  status: 'PAID' | 'OPEN' | 'REFUNDED' | 'VOID';
  currency: string;
  paidAt: string | null;
  /** When the (always full) refund completed — set on every REFUNDED invoice, as the refund service does. */
  refundedAt?: string;
}

const INVOICES: InvoiceFx[] = [
  {
    tenant: 'T1',
    amount: 500,
    status: 'PAID',
    currency: 'SAR',
    paidAt: '2033-03-05T08:00:00.000Z',
  },
  {
    tenant: 'T2',
    amount: 100,
    status: 'PAID',
    currency: 'USD',
    paidAt: '2033-03-06T08:00:00.000Z',
  },
  { tenant: 'T1', amount: 999, status: 'OPEN', currency: 'SAR', paidAt: null },
  {
    tenant: 'T1',
    amount: 777,
    status: 'REFUNDED',
    currency: 'SAR',
    paidAt: '2033-03-03T08:00:00.000Z',
    refundedAt: '2033-03-04T08:00:00.000Z',
  },
  {
    tenant: 'T1',
    amount: 200,
    status: 'PAID',
    currency: 'SAR',
    paidAt: '2033-02-27T08:00:00.000Z',
  },
];

const REFUNDS: {
  payment: string;
  amount: number;
  status: 'SUCCEEDED' | 'FAILED';
  createdAt: string;
}[] = [
  {
    payment: 'part',
    amount: 50,
    status: 'SUCCEEDED',
    createdAt: '2033-03-03T10:00:00.000Z',
  },
  {
    payment: 'full',
    amount: 80,
    status: 'SUCCEEDED',
    createdAt: '2033-03-04T10:00:00.000Z',
  },
  {
    payment: 'paid',
    amount: 999,
    status: 'FAILED',
    createdAt: '2033-03-04T11:00:00.000Z',
  },
  // The ledger row behind the part-refunded upgrade's `refunded_amount` (40).
  {
    payment: 'upgrade-part',
    amount: 40,
    status: 'SUCCEEDED',
    createdAt: '2033-03-06T14:00:00.000Z',
  },
];

const CLINIC_KEYS = () => new Set(CLINIC_PAYMENTS.map((p) => p.key));
const PLATFORM_KEYS = () => new Set(PLATFORM_PAYMENTS.map((p) => p.key));

const TENANT_CREATED: Record<Tag, string> = {
  T1: '2033-03-02T06:00:00.000Z',
  T2: '2033-02-26T06:00:00.000Z',
};

// ─────────────────────────────── Oracle ─────────────────────────────── //

const inWin = (iso: string | null, w: { from: string; to: string }) =>
  !!iso && iso >= w.from && iso < w.to;
const sum = (xs: number[]) =>
  Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;
const CAPTURED: Status[] = ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'];
const EARNING: Status[] = ['PAID', 'PARTIALLY_REFUNDED'];

function oracle(w: { from: string; to: string }) {
  const clinic = CLINIC_PAYMENTS;
  // Platform income, dated like every collected-revenue figure (audit 2026-12-03):
  // + money when received, − a refund when it COMPLETES (a closed window never changes).
  const platformKeys = PLATFORM_KEYS();
  const currencyOf = (key: string) =>
    PLATFORM_PAYMENTS.find((p) => p.key === key)?.currency;
  const collectedBy = (cur: string) =>
    sum([
      ...INVOICES.filter(
        (i) =>
          (i.status === 'PAID' || i.status === 'REFUNDED') &&
          i.currency === cur &&
          inWin(i.paidAt, w),
      ).map((i) => i.amount),
      ...INVOICES.filter(
        (i) =>
          i.status === 'REFUNDED' &&
          i.currency === cur &&
          inWin(i.refundedAt ?? null, w),
      ).map((i) => -i.amount),
      ...PLATFORM_PAYMENTS.filter(
        (p) =>
          CAPTURED.includes(p.status) &&
          p.currency === cur &&
          inWin(p.paidAt, w),
      ).map((p) => p.amount),
      ...REFUNDS.filter(
        (r) =>
          platformKeys.has(r.payment) &&
          r.status === 'SUCCEEDED' &&
          currencyOf(r.payment) === cur &&
          inWin(r.createdAt, w),
      ).map((r) => -r.amount),
    ]);
  const clinicKeys = CLINIC_KEYS();
  return {
    gross: sum(
      clinic
        .filter((p) => CAPTURED.includes(p.status) && inWin(p.paidAt, w))
        .map((p) => p.amount),
    ),
    // Gross captured in the window − clinic refunds completed in the window.
    net: sum([
      ...clinic
        .filter((p) => CAPTURED.includes(p.status) && inWin(p.paidAt, w))
        .map((p) => p.amount),
      ...REFUNDS.filter(
        (r) =>
          clinicKeys.has(r.payment) &&
          r.status === 'SUCCEEDED' &&
          inWin(r.createdAt, w),
      ).map((r) => -r.amount),
    ]),
    commission: sum(
      clinic
        .filter((p) => EARNING.includes(p.status) && inWin(p.paidAt, w))
        .map((p) => p.fee),
    ),
    failed: clinic.filter((p) => p.status === 'FAILED' && inWin(p.createdAt, w))
      .length,
    paying: new Set(
      clinic
        .filter((p) => EARNING.includes(p.status) && inWin(p.paidAt, w))
        .map((p) => p.tenant),
    ).size,
    // Clinic refunds only, dated by completion (these rows carry no completion
    // stamp, so their `created_at` is the disclosed fallback).
    refunds: sum(
      REFUNDS.filter(
        (r) =>
          clinicKeys.has(r.payment) &&
          r.status === 'SUCCEEDED' &&
          inWin(r.createdAt, w),
      ).map((r) => r.amount),
    ),
    newTenants: (Object.keys(TENANT_CREATED) as Tag[]).filter((t) =>
      inWin(TENANT_CREATED[t], w),
    ).length,
    collectedSAR: collectedBy('SAR'),
    collectedUSD: collectedBy('USD'),
  };
}

// ─────────────────────────────── Fixture ────────────────────────────── //

describe('PlatformDashboardService — real Postgres cross-verification', () => {
  let ds: DataSource;
  let service: PlatformDashboardService;
  let summary: DashboardSummary;
  const tenantIds: Record<Tag, string> = { T1: '', T2: '' };
  const paymentIds: Record<string, string> = {};
  let planId = '';

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    const suffix = randomUUID().slice(0, 8);
    // Raw SQL, not the entity: the dev schema can lag the entity by a column or
    // two (see TYPEORM_SYNCHRONIZE drift), and these three are all `tenants`
    // requires. `created_at` is a naive UTC column; the session is UTC.
    for (const tag of ['T1', 'T2'] as Tag[]) {
      const slug = `dash-audit-${tag.toLowerCase()}-${suffix}`;
      const [t] = await ds.query(
        `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
         VALUES ($1, $2, $3, $4, true, $5) RETURNING id`,
        [
          `Dashboard Audit ${tag} ${suffix}`,
          slug,
          `${slug}@example.test`,
          TenantApprovalStatus.APPROVED,
          TENANT_CREATED[tag].replace('Z', ''),
        ],
      );
      tenantIds[tag] = t.id;
    }

    for (const p of [...CLINIC_PAYMENTS, ...PLATFORM_PAYMENTS]) {
      const [row] = await ds.query(
        `INSERT INTO payments ("tenantId", amount, refunded_amount, platform_fee, status, purpose, currency, paid_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [
          tenantIds[p.tenant],
          p.amount,
          p.refunded,
          p.fee,
          p.status,
          p.purpose,
          p.currency,
          p.paidAt,
          p.createdAt.replace('Z', ''),
        ],
      );
      paymentIds[p.key] = row.id;
    }

    for (const r of REFUNDS) {
      await ds.query(
        `INSERT INTO refunds ("paymentId", "tenantId", amount, status, created_at) VALUES ($1, $2, $3, $4, $5)`,
        [
          paymentIds[r.payment],
          tenantIds.T1,
          r.amount,
          r.status,
          r.createdAt.replace('Z', ''),
        ],
      );
    }

    const [plan] = await ds.query(
      `INSERT INTO subscription_plans (name, price, billing_cycle) VALUES ($1, 1000, 'MONTHLY') RETURNING id`,
      [`Dashboard Audit Plan ${suffix}`],
    );
    planId = plan.id;

    // T1 pays (ACTIVE), T2 is on a TRIAL of the same plan.
    const subIds: Record<Tag, string> = { T1: '', T2: '' };
    for (const [tag, status] of [
      ['T1', 'ACTIVE'],
      ['T2', 'TRIAL'],
    ] as const) {
      const [s] = await ds.query(
        `INSERT INTO subscriptions ("tenantId", "planId", status, starts_at, ends_at, auto_renew)
         VALUES ($1, $2, $3, now() - interval '1 day', now() + interval '30 days', true) RETURNING id`,
        [tenantIds[tag], planId, status],
      );
      subIds[tag] = s.id;
    }

    let n = 0;
    for (const inv of INVOICES) {
      n += 1;
      await ds.query(
        `INSERT INTO subscription_invoices (tenant_id, subscription_id, amount, status, currency, paid_at, period_start, period_end, refunded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          tenantIds[inv.tenant],
          subIds[inv.tenant],
          inv.amount,
          inv.status,
          inv.currency,
          inv.paidAt,
          // Distinct periods: (subscription_id, period_start) is unique.
          new Date(Date.UTC(2040, 0, n)),
          new Date(Date.UTC(2040, 0, n + 1)),
          inv.refundedAt ?? null,
        ],
      );
    }

    service = new PlatformDashboardService(
      ds,
      { get: jest.fn().mockReturnValue(14) } as unknown as ConfigService,
      {
        healthSnapshot: jest.fn().mockResolvedValue({
          database: 'up',
          redis: 'up',
          workers: 'up',
          workerHeartbeatAgeSeconds: 1,
          queueBacklog: 0,
          failedJobs: 0,
          webhookFailures: 0,
        }),
      } as unknown as MonitoringService,
      {
        kpis: jest.fn().mockResolvedValue({ urgent: 0, open: 0 }),
      } as unknown as SupportTicketService,
      {
        kvGet: jest.fn().mockResolvedValue(null),
        kvSet: jest.fn(),
      } as unknown as QueueService,
    );

    summary = await service.summary({ from: WINDOW.from, to: WINDOW.to });
  }, 120_000);

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    const ids = Object.values(tenantIds).filter(Boolean);
    if (ids.length) {
      await ds.query(`DELETE FROM refunds WHERE "tenantId" = ANY($1)`, [ids]);
      await ds.query(`DELETE FROM payments WHERE "tenantId" = ANY($1)`, [ids]);
      await ds.query(
        `DELETE FROM subscription_invoices WHERE tenant_id = ANY($1)`,
        [ids],
      );
      await ds.query(`DELETE FROM subscriptions WHERE "tenantId" = ANY($1)`, [
        ids,
      ]);
      await ds.query(`DELETE FROM tenants WHERE id = ANY($1)`, [ids]);
    }
    if (planId)
      await ds.query(`DELETE FROM subscription_plans WHERE id = $1`, [planId]);
    await ds.destroy();
  }, 60_000);

  const cur = oracle(WINDOW);
  const prev = oracle(PREV);

  it('resolves the custom window half-open, with the same-length window before it', () => {
    expect(summary.range).toMatchObject({
      from: WINDOW.from,
      to: WINDOW.to,
      previousFrom: PREV.from,
      previousTo: PREV.to,
      bucket: 'day',
      timezone: 'Asia/Riyadh',
    });
  });

  it('gross volume = every captured clinic payment at its charged amount, boundaries respected', () => {
    // Hand-checked: 25 (on `from`) + 100 + 200 + 80 (later refunded in full); 30 (on `to`) excluded.
    expect(cur.gross).toBe(405);
    expect(summary.metrics.grossVolume).toMatchObject({
      current: cur.gross,
      previous: prev.gross,
    });
  });

  it('net volume = gross captured − refunds completed in the window (gross − refunds = net)', () => {
    expect(cur.net).toBe(275);
    expect(cur.gross - cur.refunds).toBe(cur.net);
    expect(summary.metrics.netVolume).toMatchObject({
      current: cur.net,
      previous: prev.net,
    });
  });

  it('marketplace commission counts PAID and PARTIALLY_REFUNDED fees only', () => {
    expect(cur.commission).toBe(32.5);
    expect(summary.metrics.platformRevenue).toMatchObject({
      current: cur.commission,
      previous: prev.commission,
    });
  });

  it('failed payments are clinic payments keyed by created_at; a failed add-on is not counted', () => {
    expect(summary.metrics.failedPayments).toMatchObject({
      current: cur.failed,
      previous: prev.failed,
    });
    expect(cur.failed).toBe(1);
  });

  it('paying clinics are DISTINCT tenants, not payments', () => {
    expect(summary.metrics.payingTenants).toMatchObject({
      current: cur.paying,
      previous: prev.paying,
    });
    expect(cur.paying).toBe(1);
  });

  it('refunds sum SUCCEEDED refunds only', () => {
    expect(cur.refunds).toBe(130);
    expect(summary.metrics.refunds).toMatchObject({
      current: cur.refunds,
      previous: prev.refunds,
    });
  });

  it('new clinics come from tenants.created_at', () => {
    expect(summary.metrics.newTenants).toMatchObject({
      current: cur.newTenants,
      previous: prev.newTenants,
    });
  });

  it('collected revenue = paid invoices + platform-purpose payments net of refunds, per currency', () => {
    expect(cur.collectedSAR).toBe(860); // 500 invoice + 300 add-on + (100 − 40) upgrade
    expect(cur.collectedUSD).toBe(100);
    expect(summary.collectedCurrencies).toEqual(['SAR', 'USD']);
    expect(summary.collectedRevenueByCurrency).toEqual([
      {
        currency: 'SAR',
        current: cur.collectedSAR,
        previous: prev.collectedSAR,
      },
      {
        currency: 'USD',
        current: cur.collectedUSD,
        previous: prev.collectedUSD,
      },
    ]);
    expect(summary.metrics.collectedRevenue.current).toBe(
      sum([cur.collectedSAR, cur.collectedUSD]),
    );
    expect(summary.metrics.collectedRevenue.previous).toBe(
      sum([prev.collectedSAR, prev.collectedUSD]),
    );
  });

  it('reports the marketplace currency set separately from the collected one', () => {
    expect(summary.currencies).toEqual(['SAR']);
  });

  it('series: one bucket per Saudi day inside the window — no trailing bucket for an exclusive midnight `to`', () => {
    const days = [
      '2033-03-01',
      '2033-03-02',
      '2033-03-03',
      '2033-03-04',
      '2033-03-05',
      '2033-03-06',
      '2033-03-07',
    ];
    expect(summary.series.tenantGrowth.map((p) => p.bucket)).toEqual(days);
    expect(summary.series.revenue.map((p) => p.bucket)).toEqual(days);
    expect(summary.series.collectedRevenue.map((p) => p.bucket)).toEqual(days);
  });

  it('series totals equal the tiles they sit under', () => {
    const total = (xs: { value: number }[]) => sum(xs.map((x) => x.value));
    expect(total(summary.series.tenantGrowth)).toBe(
      summary.metrics.newTenants.current,
    );
    expect(total(summary.series.revenue)).toBe(
      summary.metrics.platformRevenue.current,
    );
    expect(total(summary.series.collectedRevenue)).toBe(
      summary.metrics.collectedRevenue.current,
    );
    // Part-refunded commission lands on its own day.
    expect(
      summary.series.revenue.find((p) => p.bucket === '2033-03-03')?.value,
    ).toBe(20);
  });

  it('plan mix: a trial occupies the plan but adds no contracted monthly value', async () => {
    const snap = await service.snapshot({ bypassCache: true });
    const row = snap.subscriptions.byPlan.find((p) => p.planId === planId);
    expect(row).toMatchObject({ count: 2, monthlyValue: 1000 });
  });
});
