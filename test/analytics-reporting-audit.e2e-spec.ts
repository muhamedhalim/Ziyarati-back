/**
 * Full Analytics & Reporting audit (2026-12-03) — the refund lifecycle, end to end,
 * over HTTP against real Postgres + Redis. Only Tap's network is stubbed
 * (`TapSandbox` at the `TapApiClient` boundary); payments are captured through the
 * public pay API + Tap's signed webhook, refunds through `POST /refunds` and Tap's
 * signed refund webhook, exactly as in production.
 *
 * Every expected figure is computed HERE from the known transaction amounts (the
 * `ledger` below), never by calling the code under test, and is cross-checked
 * against an independent SQL oracle written in this file.
 *
 * Known transactions (service price 250 SAR, so every online payment is 250):
 *   Clinic A  P1 paid, no refund                              (+ a duplicated capture webhook)
 *             P2 paid, FULL refund (Tap answers REFUNDED)
 *             P3 paid, PARTIAL refund 60
 *             P4 paid, refund 50 → Tap PENDING → webhook REFUNDED (+ duplicated webhook)
 *             P5 paid, refund 100 DECLINED by Tap → FAILED (never deducted)
 *             P6 paid in the PREVIOUS month (backdated), FULL refund now
 *   Clinic B  P7 paid, no refund
 *   Platform  a subscription invoice of A paid in the previous month and refunded now
 *
 * Scenarios (audit brief §7): 1 payment · 2 full refund · 3 partial refund ·
 * 4 pending refund not deducted · 5 failed refund not counted · 6 duplicate
 * webhooks · 7 multi-clinic platform totals · 8 isolation · 9 day/month/year ·
 * 10 dashboard = detail = DB · 11 immediate updates · 12 no stale cache.
 *
 * Set AUDIT_EVIDENCE_FILE to write every (metric, expected, actual) comparison as JSON.
 */
import './utils/tap-e2e-env.setup';
import './utils/tap-e2e-booking.setup';
import { TEST_META_ENV } from './utils/whatsapp-meta-env-configured.setup';
void TEST_META_ENV;

import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

import { createE2eApp, authHeader, type E2eApp } from './utils/whatsapp-e2e-app';
import { TapSandbox, settle } from './utils/tap-e2e';
import { TapBookingFixtures, type Clinic } from './utils/tap-booking-fixtures';

import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { Payment } from '../src/entities/Payments/Payment';

const API = '/api/v1';
const SUITE = `aud-${randomUUID().slice(0, 8)}`;
const TZ = 'Asia/Riyadh';
const PRICE = 250;

const cents = (v: unknown): number => Math.round(Number(v ?? 0) * 100);

/** `YYYY-MM-DD` of an instant on the Riyadh calendar. */
const riyadhDate = (d: Date): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
/** The UTC instant of Riyadh midnight starting `ymd` (Riyadh is UTC+3, no DST). */
const riyadhMidnight = (ymd: string): Date => new Date(`${ymd}T00:00:00+03:00`);
const addDays = (ymd: string, n: number): string =>
  riyadhDate(new Date(riyadhMidnight(ymd).getTime() + n * 86_400_000 + 3_600_000));

interface Evidence {
  scenario: string;
  metric: string;
  expected: number | string;
  actual: number | string;
  pass: boolean;
}
const evidence: Evidence[] = [];
/**
 * Soft assertions: every comparison of a test is recorded (so the evidence file
 * holds the full before/after picture), and the test fails in `afterEach` if any
 * comparison did not match.
 */
let mismatches: string[] = [];

/** Compare money in integer cents and record the comparison as evidence. */
function money(scenario: string, metric: string, actual: unknown, expected: number) {
  const pass = cents(actual) === cents(expected);
  evidence.push({ scenario, metric, expected, actual: Number(actual), pass });
  if (!pass) mismatches.push(`${metric}: expected ${expected}, got ${Number(actual)}`);
}
function count(scenario: string, metric: string, actual: unknown, expected: number) {
  const pass = Number(actual) === expected;
  evidence.push({ scenario, metric, expected, actual: Number(actual), pass });
  if (!pass) mismatches.push(`${metric}: expected ${expected}, got ${Number(actual)}`);
}

describe('Analytics & reporting audit — refund lifecycle end to end (real Postgres + Redis)', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  let fx: TapBookingFixtures;
  let a: Clinic;
  let b: Clinic;
  let superToken = '';

  // The clock of the run, on the Riyadh calendar.
  const today = riyadhDate(new Date());
  const monthStart = `${today.slice(0, 7)}-01`;
  const prevMonthDay = addDays(monthStart, -5); // always the previous calendar month
  const prevMonthInstant = new Date(`${prevMonthDay}T09:00:00+03:00`);
  const yearStart = `${today.slice(0, 4)}-01-01`;

  const p: Record<string, Payment> = {};
  const charges: Record<string, Record<string, unknown>> = {};
  let p4TapRefund: Record<string, unknown> = {};
  let p4RefundId = '';
  let subscriptionInvoiceId = '';

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const get = (token: string, path: string) =>
    http()
      .get(`${API}${path}`)
      .set(...authHeader(token));
  const publicPost = (path: string) => http().post(`${API}${path}`);
  const refund = (token: string, paymentId: string, body: Record<string, unknown> = {}) =>
    http()
      .post(`${API}/refunds`)
      .set(...authHeader(token))
      .send({ paymentId, ...body });

  const paid = async (c: Clinic, key: string) => {
    const r = await fx.paidBooking(c, publicPost);
    p[key] = r.payment;
    charges[key] = r.charge as Record<string, unknown>;
    return r.payment;
  };

  /** Independent SQL oracle: clinic money in [start, end) — written here, not imported. */
  const oracle = async (tenantId: string, start: Date, end: Date) => {
    const [row] = await db().query(
      `SELECT
         (SELECT COALESCE(SUM(amount),0) FROM payments
           WHERE "tenantId"=$1 AND deleted_at IS NULL AND purpose IN ('BOOKING','MANUAL')
             AND status IN ('PAID','PARTIALLY_REFUNDED','REFUNDED')
             AND paid_at >= $2 AND paid_at < $3) AS gross,
         (SELECT COALESCE(SUM(r.amount),0) FROM refunds r JOIN payments x ON x.id = r."paymentId"
           WHERE r."tenantId"=$1 AND r.status='SUCCEEDED' AND x.purpose IN ('BOOKING','MANUAL')
             AND r.completed_at >= $2 AND r.completed_at < $3) AS refunds,
         (SELECT COALESCE(SUM(r.amount),0) FROM refunds r
           WHERE r."tenantId"=$1 AND r.status='PENDING') AS pending,
         (SELECT COALESCE(SUM(r.amount),0) FROM refunds r
           WHERE r."tenantId"=$1 AND r.status='FAILED') AS failed`,
      [tenantId, start, end],
    );
    return {
      gross: Number(row.gross),
      refunds: Number(row.refunds),
      pending: Number(row.pending),
      failed: Number(row.failed),
      collected: (cents(row.gross) - cents(row.refunds)) / 100,
    };
  };

  const dayWindow = () => ({
    start: riyadhMidnight(today),
    end: riyadhMidnight(addDays(today, 1)),
  });

  const summary = (token: string, from: string, to: string) =>
    get(token, `/analytics/finance/summary?from=${from}&to=${to}`).expect(200);
  const revenueTrendTotal = async (token: string, from: string, to: string) => {
    const res = await get(token, `/analytics/trends/revenue?from=${from}&to=${to}`).expect(200);
    return ((res.body.data ?? []) as Array<{ revenue: number }>).reduce(
      (s, r) => s + cents(r.revenue),
      0,
    ) / 100;
  };

  beforeAll(async () => {
    e2e = await createE2eApp((x) => x.overrideProvider(TapApiClient).useValue(tap.asClient()));
    fx = new TapBookingFixtures(e2e, tap, SUITE);
    a = await fx.makeClinic('auda');
    b = await fx.makeClinic('audb');
    await fx.approve(a);
    await fx.approve(b);
    for (const t of [a.tenantId, b.tenantId]) {
      await db().query(
        `INSERT INTO tenant_settings (tenant_id, currency) VALUES ($1,'SAR')
         ON CONFLICT (tenant_id) DO UPDATE SET currency = 'SAR'`,
        [t],
      );
    }
    superToken = await fx.createSuperAdmin();
  }, 240_000);

  afterAll(async () => {
    if (process.env.AUDIT_EVIDENCE_FILE) {
      writeFileSync(process.env.AUDIT_EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
    }
    await settle();
    await e2e.app.close();
  }, 30_000);

  beforeEach(() => {
    tap.refundStatus = 'REFUNDED';
    tap.failNextRefundWith = null;
    mismatches = [];
  });

  afterEach(() => {
    const found = mismatches;
    mismatches = [];
    expect(found).toEqual([]);
  });

  // Platform figures are compared as DELTAS around this suite's own transactions, so
  // rows other suites left in the shared e2e database cannot move the expectation.
  let kpisBefore: Record<string, any> = {};
  let dashTodayBefore: Record<string, any> = {};

  const dashToday = async () => {
    const { start, end } = dayWindow();
    const res = await get(
      superToken,
      `/platform/dashboard/summary?from=${start.toISOString()}&to=${end.toISOString()}`,
    ).expect(200);
    return res.body;
  };

  // ══════════════════════ 1. a successful payment ══════════════════════ //

  it('S1/S11/S12. a captured payment shows on the clinic Financial tab, revenue trend and the DB immediately (no stale cache)', async () => {
    kpisBefore = (await get(superToken, '/platform/finance/kpis').expect(200)).body;
    dashTodayBefore = await dashToday();

    // Warm every cache first, so a stale entry would be served if not invalidated.
    const warm = await summary(a.owner.token, today, today);
    money('S1', 'A finance summary collectedRevenue (warm, before)', warm.body.metrics.collectedRevenue, 0);
    money('S1', 'A revenue trend total (warm, before)', await revenueTrendTotal(a.owner.token, today, today), 0);

    await paid(a, 'P1');

    const s = await summary(a.owner.token, today, today);
    money('S1', 'A grossCollections today', s.body.metrics.grossCollections, PRICE);
    money('S1', 'A collectedRevenue today', s.body.metrics.collectedRevenue, PRICE);
    money('S12', 'A revenue trend total today (DASHBOARD cache)', await revenueTrendTotal(a.owner.token, today, today), PRICE);
    const o = await oracle(a.tenantId, dayWindow().start, dayWindow().end);
    money('S10', 'DB oracle collected today', o.collected, PRICE);
  });

  it('S6. a duplicated capture webhook is applied once: no second payment, no double count', async () => {
    await tap.deliver(e2e.app, charges.P1).expect(200);
    await settle();
    const [{ n }] = await db().query(
      `SELECT COUNT(*)::int AS n FROM payments WHERE "tenantId"=$1 AND status IN ('PAID','PARTIALLY_REFUNDED','REFUNDED')`,
      [a.tenantId],
    );
    count('S6', 'A captured payments after duplicate capture webhook', n, 1);
    const s = await summary(a.owner.token, today, today);
    money('S6', 'A grossCollections after duplicate webhook', s.body.metrics.grossCollections, PRICE);
  });

  // ══════════════════════ 2. full refund, 3. partial refund ══════════════════════ //

  it('S2. a FULL refund is deducted at once from collected revenue (clinic summary, trend, DB)', async () => {
    await paid(a, 'P2');
    const res = await refund(a.owner.token, p.P2.id, { reason: 'audit full' }).expect(201);
    expect(res.body).toMatchObject({ status: 'SUCCEEDED', amount: PRICE });

    const s = await summary(a.owner.token, today, today);
    money('S2', 'A grossCollections (P1+P2)', s.body.metrics.grossCollections, 2 * PRICE);
    money('S2', 'A refunds.total', s.body.metrics.refunds.total, PRICE);
    money('S2', 'A collectedRevenue', s.body.metrics.collectedRevenue, PRICE);
    money('S11', 'A revenue trend after full refund (no reload)', await revenueTrendTotal(a.owner.token, today, today), PRICE);
  });

  it('S3/S12. a PARTIAL refund leaves the remainder as net revenue — and no cached figure survives it', async () => {
    await paid(a, 'P3');
    // Warm the trend, staff report and Financial tab AFTER the capture, BEFORE the
    // refund: a staff-issued refund must invalidate them (it emits no payment.refunded).
    const warmTrend = await revenueTrendTotal(a.owner.token, today, today);
    money('S12', 'A revenue trend warm before partial refund', warmTrend, 3 * PRICE - PRICE);
    const staffReport = async () => {
      const res = await get(a.owner.token, `/analytics/reports/staff?from=${today}&to=${today}`).expect(200);
      const rows = (res.body.data ?? res.body) as Array<{ revenue: number }>;
      return rows.reduce((x, r) => x + cents(r.revenue), 0) / 100;
    };
    money('S12', 'A staff report warm before partial refund', await staffReport(), 3 * PRICE - PRICE);
    await summary(a.owner.token, today, today);

    await refund(a.owner.token, p.P3.id, { amount: 60, reason: 'audit partial' }).expect(201);
    money('S12', 'A revenue trend right after a staff refund (DASHBOARD cache)', await revenueTrendTotal(a.owner.token, today, today), 3 * PRICE - PRICE - 60);
    money('S12', 'A staff report right after a staff refund (STAFF cache)', await staffReport(), 3 * PRICE - PRICE - 60);
    const row = await fx.paymentRow(p.P3.id);
    expect(row.status).toBe('PARTIALLY_REFUNDED');
    money('S3', 'P3 refunded_amount mirror', row.refunded_amount, 60);

    const s = await summary(a.owner.token, today, today);
    money('S3', 'A grossCollections (P1..P3)', s.body.metrics.grossCollections, 3 * PRICE);
    money('S3', 'A refunds.total', s.body.metrics.refunds.total, PRICE + 60);
    money('S3', 'A collectedRevenue', s.body.metrics.collectedRevenue, 3 * PRICE - PRICE - 60);
  });

  // ══════════════════════ 4. pending refund, 6. duplicated refund webhook ══════════════════════ //

  it('S4. a PENDING refund is NOT deducted until the gateway confirms it', async () => {
    await paid(a, 'P4');
    tap.refundStatus = 'PENDING';
    const res = await refund(a.owner.token, p.P4.id, { amount: 50, reason: 'audit pending' }).expect(201);
    expect(res.body.status).toBe('PENDING');
    p4RefundId = res.body.id;
    p4TapRefund = tap.lastRefund() as Record<string, unknown>;

    const s = await summary(a.owner.token, today, today);
    money('S4', 'A refunds.total while P4 refund PENDING', s.body.metrics.refunds.total, PRICE + 60);
    money('S4', 'A collectedRevenue while PENDING', s.body.metrics.collectedRevenue, 4 * PRICE - PRICE - 60);
    const o = await oracle(a.tenantId, dayWindow().start, dayWindow().end);
    money('S4', 'DB oracle pending refunds (excluded)', o.pending, 50);
    money('S10', 'DB oracle collected while pending', o.collected, 4 * PRICE - PRICE - 60);
  });

  it('S4/S6/S11. the confirming webhook deducts it once; a redelivered webhook changes nothing', async () => {
    // Backdate the REQUEST by two days: a refund is dated by when it COMPLETES.
    await db().query(
      `UPDATE refunds SET created_at = now() - interval '2 days' WHERE id = $1`,
      [p4RefundId],
    );
    tap.setRefundStatus(String(p4TapRefund.id), 'REFUNDED');
    await tap.deliverRefund(e2e.app, p4TapRefund).expect(200);
    await settle();
    await tap.deliverRefund(e2e.app, p4TapRefund).expect(200); // duplicate
    await settle();

    const [{ n, s }] = await db().query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0) AS s FROM refunds
        WHERE "paymentId"=$1 AND status='SUCCEEDED'`,
      [p.P4.id],
    );
    count('S6', 'P4 succeeded refund rows after duplicate webhook', n, 1);
    money('S6', 'P4 succeeded refund amount', s, 50);

    const sum = await summary(a.owner.token, today, today);
    money('S4', 'A refunds.total after confirmation', sum.body.metrics.refunds.total, PRICE + 60 + 50);
    money('S4', 'A collectedRevenue after confirmation', sum.body.metrics.collectedRevenue, 4 * PRICE - PRICE - 60 - 50);
  });

  // ══════════════════════ 5. failed refund ══════════════════════ //

  it('S5. a refund the gateway DECLINES is FAILED and never counted', async () => {
    await paid(a, 'P5');
    tap.refundStatus = 'DECLINED';
    await refund(a.owner.token, p.P5.id, { amount: 100, reason: 'audit declined' }).expect(422);
    const row = await fx.paymentRow(p.P5.id);
    expect(row.status).toBe('PAID');
    money('S5', 'P5 refunded_amount after decline', row.refunded_amount, 0);

    const s = await summary(a.owner.token, today, today);
    money('S5', 'A refunds.total (failed excluded)', s.body.metrics.refunds.total, PRICE + 60 + 50);
    const o = await oracle(a.tenantId, dayWindow().start, dayWindow().end);
    money('S5', 'DB oracle failed refunds (excluded)', o.failed, 100);
  });

  // ══════════════════════ refund of a previous-month payment ══════════════════════ //

  it('S9. a refund of LAST month’s payment reduces THIS month; last month never changes', async () => {
    await paid(a, 'P6');
    await db().query(
      `UPDATE payments SET paid_at = $2, created_at = $2 WHERE id = $1`,
      [p.P6.id, prevMonthInstant],
    );
    const prevFrom = `${prevMonthDay.slice(0, 7)}-01`;
    const prevBefore = await summary(a.owner.token, prevFrom, addDays(monthStart, -1));
    money('S9', 'A previous month collected before the refund', prevBefore.body.metrics.collectedRevenue, PRICE);

    await refund(a.owner.token, p.P6.id, { reason: 'audit late refund' }).expect(201);

    const prevAfter = await summary(a.owner.token, prevFrom, addDays(monthStart, -1));
    money('S9', 'A previous month collected after the refund (unchanged)', prevAfter.body.metrics.collectedRevenue, PRICE);
    const day = await summary(a.owner.token, today, today);
    money('S9', 'A today refunds.total (incl. P6 refund)', day.body.metrics.refunds.total, PRICE + 60 + 50 + PRICE);
    money('S9', 'A today collectedRevenue', day.body.metrics.collectedRevenue, 5 * PRICE - (PRICE + 60 + 50 + PRICE));
  });

  // ══════════════════════ 7. multi-clinic ══════════════════════ //

  it('S7. clinic B’s payment is its own', async () => {
    await paid(b, 'P7');
    const s = await summary(b.owner.token, today, today);
    money('S7', 'B collectedRevenue today', s.body.metrics.collectedRevenue, PRICE);
  });

  // ══════════════════════ 9 / 10. periods + consistency ══════════════════════ //

  const A_TODAY = { gross: 5 * PRICE, refunds: PRICE + 60 + 50 + PRICE };

  it('S9/S10. day, month and year figures equal the DB oracle and the expected ledger', async () => {
    const monthEnd = addDays(`${addDays(monthStart, 40).slice(0, 7)}-01`, -1);
    const yearEnd = `${today.slice(0, 4)}-12-31`;
    const p6InYear = prevMonthDay.slice(0, 4) === today.slice(0, 4);
    const windows: Array<[string, string, string, number, number]> = [
      ['day', today, today, A_TODAY.gross, A_TODAY.refunds],
      ['month', monthStart, monthEnd, A_TODAY.gross, A_TODAY.refunds],
      ['year', yearStart, yearEnd, A_TODAY.gross + (p6InYear ? PRICE : 0), A_TODAY.refunds],
    ];
    for (const [name, from, to, gross, refunds] of windows) {
      const s = await summary(a.owner.token, from, to);
      money('S9', `A ${name} grossCollections`, s.body.metrics.grossCollections, gross);
      money('S9', `A ${name} refunds.total`, s.body.metrics.refunds.total, refunds);
      money('S9', `A ${name} collectedRevenue`, s.body.metrics.collectedRevenue, gross - refunds);
      const o = await oracle(a.tenantId, riyadhMidnight(from), riyadhMidnight(addDays(to, 1)));
      money('S10', `DB oracle ${name} collected`, o.collected, gross - refunds);
      // dashboard (trend) = detail (summary) = DB
      money('S10', `A ${name} revenue trend total = summary`, await revenueTrendTotal(a.owner.token, from, to), gross - refunds);
      const bd = await get(
        a.owner.token,
        `/analytics/finance/breakdown?from=${from}&to=${to}&dimension=period&granularity=day`,
      ).expect(200);
      const rowsSum =
        (bd.body.rows as Array<{ collectedRevenue: number }>).reduce((x, r) => x + cents(r.collectedRevenue), 0) / 100;
      money('S10', `A ${name} breakdown Σ rows = total`, rowsSum, gross - refunds);
    }
  });

  it('S10. staff performance revenue (the visit’s doctor) equals collected revenue', async () => {
    const res = await get(a.owner.token, `/analytics/performance/staff?from=${today}&to=${today}`).expect(200);
    const rows = (res.body.data ?? res.body.rows ?? []) as Array<{ staffId?: string; revenue: number }>;
    const total = rows.reduce((x, r) => x + cents(r.revenue), 0) / 100;
    money('S10', 'A staff performance Σ revenue today', total, A_TODAY.gross - A_TODAY.refunds);
  });

  it('S3/S6. every payment’s refunded_amount mirror equals its SUCCEEDED refunds (no lost or doubled refund)', async () => {
    const rows = await db().query(
      `SELECT x.id, x.refunded_amount,
              COALESCE((SELECT SUM(r.amount) FROM refunds r WHERE r."paymentId"=x.id AND r.status='SUCCEEDED'),0) AS ledger
         FROM payments x WHERE x."tenantId" = ANY($1)`,
      [[a.tenantId, b.tenantId]],
    );
    const bad = rows.filter((r: any) => cents(r.refunded_amount) !== cents(r.ledger));
    count('S6', 'payments whose mirror ≠ refund ledger', bad.length, 0);
  });

  // ══════════════════════ 8. isolation ══════════════════════ //

  it('S8. clinic A never sees B’s money, cannot name B’s branch, cannot pass a tenantId, cannot read platform finance', async () => {
    const s = await summary(a.owner.token, today, today);
    money('S8', 'A gross excludes B', s.body.metrics.grossCollections, A_TODAY.gross);
    await get(a.owner.token, `/analytics/finance/summary?from=${today}&to=${today}&branchId=${b.branchId}`).expect(404);
    await get(a.owner.token, `/analytics/finance/summary?from=${today}&to=${today}&tenantId=${b.tenantId}`).expect(400);
    await get(a.owner.token, `/analytics/trends/revenue?from=${today}&to=${today}&branchId=${b.branchId}`).then((r) =>
      expect([403, 404]).toContain(r.status),
    );
    await get(a.owner.token, '/platform/finance/kpis').expect(403);
    await get(a.owner.token, `/platform/finance/clinics/${b.tenantId}/summary`).expect(403);
    await get(a.owner.token, '/platform/dashboard/summary').expect(403);
  });

  // ══════════════════════ Super Admin ══════════════════════ //

  it('S7. /platform/finance/clinics/:id — totals reconcile: total − refunds − fees = net; refunds = the clinic’s own refunds', async () => {
    const res = await get(superToken, `/platform/finance/clinics/${a.tenantId}/summary`).expect(200);
    const t = res.body.totals;
    money('S7', 'A platform clinic summary totalRevenue (gross captured, all time)', t.totalRevenue, 6 * PRICE);
    money('S7', 'A platform clinic summary refunds', t.refunds, A_TODAY.refunds);
    money(
      'S7',
      'A platform clinic summary netRevenue = total − refunds − fees',
      t.netRevenue,
      (cents(t.totalRevenue) - cents(t.refunds) - cents(t.gatewayFees) - cents(t.platformFees)) / 100,
    );
    count('S7', 'A platform clinic summary successfulPayments (captured)', t.successfulPayments, 6);
    const dailySum =
      (res.body.daily as Array<{ revenue: number }>).reduce((x, r) => x + cents(r.revenue), 0) / 100;
    const p6InLast30 = Date.now() - prevMonthInstant.getTime() <= 30 * 86_400_000;
    money(
      'S10',
      'A platform clinic daily chart Σ (last 30 days) = collected',
      dailySum,
      A_TODAY.gross - A_TODAY.refunds + (p6InLast30 ? PRICE : 0),
    );
    const bRes = await get(superToken, `/platform/finance/clinics/${b.tenantId}/summary`).expect(200);
    money('S7', 'B platform clinic summary totalRevenue', bRes.body.totals.totalRevenue, PRICE);
  });

  it('S7. /platform/finance KPIs: deltas over this suite equal the known transactions of A + B', async () => {
    const k = (await get(superToken, '/platform/finance/kpis').expect(200)).body;
    const d = (key: string) => (cents(k[key]) - cents(kpisBefore[key])) / 100;
    // Refunds completed today: P2 250, P3 60, P4 50, P6 250 (P5's declined refund excluded).
    money('S7', 'platform refunds delta', d('refunds'), A_TODAY.refunds);
    // Today's revenue = captured today − refunds completed today (P6 was captured last month).
    money('S7', 'platform todayRevenue delta (A+B)', d('todayRevenue'), 6 * PRICE - A_TODAY.refunds);
    count('S7', 'platform todayTransactions delta (captured today, A+B)', k.todayTransactions - kpisBefore.todayTransactions, 6);
  });

  it('S10. /platform/finance: every KPI tile equals its own drill-down', async () => {
    const k = (await get(superToken, '/platform/finance/kpis').expect(200)).body;
    for (const metric of [
      'todayRevenue',
      'monthlyRevenue',
      'clinicRevenue',
      'netRevenue',
      'gatewayFees',
      'platformFees',
      'todayTransactions',
      'refunds',
      'failedPayments',
      'averageBookingValue',
      'moneyWaitingSplit',
      'averageClinicRevenue',
    ]) {
      const dd = await get(superToken, `/platform/finance/metrics/${metric}`).expect(200);
      money('S10', `platform KPI ${metric}: tile = drill-down`, dd.body.summary.primary, Number(k[metric]));
    }
  });

  it('S10. a KPI drill-down’s CSV export accepts the drill-down’s own filters and exports the same rows', async () => {
    const dd = await get(superToken, `/platform/finance/metrics/refunds?tenantId=${a.tenantId}`).expect(200);
    const res = await http()
      .get(`${API}/platform/finance/transactions/export`)
      .query(dd.body.appliedFilters)
      .set(...authHeader(superToken));
    count('S10', 'drill-down CSV export HTTP status', res.status, 200);
    const lines = res.status === 200 ? String(res.body.content).split('\n').length - 1 : -1;
    // A's refunded payments: P2, P3, P4, P6 (P5's refund was declined).
    count('S10', 'refunds drill-down count (A)', dd.body.summary.count, 4);
    count('S10', 'refunds drill-down CSV rows = drill-down count', lines, dd.body.summary.count);
  });

  it('S7/S9. /platform/dashboard (today): refunds dated by completion; gross − refunds = net', async () => {
    const now = await dashToday();
    const d = (m: string) =>
      (cents(now.metrics[m].current) - cents(dashTodayBefore.metrics[m].current)) / 100;
    money('S7', 'dashboard grossVolume delta (captured today A+B)', d('grossVolume'), 6 * PRICE);
    // P4's refund was REQUESTED two days ago but COMPLETED today: it belongs to today.
    money('S9', 'dashboard refunds delta (completed today)', d('refunds'), A_TODAY.refunds);
    money('S10', 'dashboard netVolume delta = gross − refunds', d('netVolume'), 6 * PRICE - A_TODAY.refunds);
  });

  it('S9. /platform/dashboard: platform income — a refunded subscription invoice stays in the month it was paid; the refund lands when it completes', async () => {
    const [sub] = await db().query(
      `SELECT id FROM subscriptions WHERE "tenantId"=$1 ORDER BY starts_at DESC LIMIT 1`,
      [a.tenantId],
    );
    let subscriptionId = sub?.id as string | undefined;
    if (!subscriptionId) {
      const [plan] = await db().query(
        `INSERT INTO subscription_plans (name, price, billing_cycle)
         VALUES ($1, 100, 'MONTHLY') RETURNING id`,
        [`Audit plan ${SUITE}`],
      );
      const [s] = await db().query(
        `INSERT INTO subscriptions ("tenantId","planId", status, starts_at, ends_at)
         VALUES ($1,$2,'ACTIVE', now() - interval '60 days', now() + interval '300 days') RETURNING id`,
        [a.tenantId, plan.id],
      );
      subscriptionId = s.id;
    }
    const prevStart = riyadhMidnight(`${prevMonthDay.slice(0, 7)}-01`);
    const prevEnd = riyadhMidnight(monthStart);
    const window = (from: Date, to: Date) =>
      get(superToken, `/platform/dashboard/summary?from=${from.toISOString()}&to=${to.toISOString()}`).expect(200);

    const before = (await window(prevStart, prevEnd)).body.metrics.collectedRevenue.current;
    const todayBefore = (await dashToday()).metrics.collectedRevenue.current;

    const [inv] = await db().query(
      `INSERT INTO subscription_invoices (tenant_id, subscription_id, amount, status, currency, paid_at, issued_at, period_start, period_end)
       VALUES ($1,$2,100,'PAID','SAR',$3,$3,$3,$3::timestamptz + interval '30 days') RETURNING id`,
      [a.tenantId, subscriptionId, prevMonthInstant],
    );
    subscriptionInvoiceId = inv.id;
    const paidPrev = (await window(prevStart, prevEnd)).body.metrics.collectedRevenue.current;
    money('S9', 'platform income previous month after a 100 subscription payment', cents(paidPrev) / 100 - cents(before) / 100, 100);

    // The refund completes NOW (the state SubscriptionInvoiceRefundService leaves behind).
    await db().query(
      `UPDATE subscription_invoices SET status='REFUNDED', refunded_at = now(), refund_requested_at = now() WHERE id=$1`,
      [subscriptionInvoiceId],
    );
    const afterPrev = (await window(prevStart, prevEnd)).body.metrics.collectedRevenue.current;
    money('S9', 'platform income previous month after the refund (unchanged)', cents(afterPrev) / 100 - cents(before) / 100, 100);
    const todayAfter = (await dashToday()).metrics.collectedRevenue.current;
    money('S9', 'platform income today: the subscription refund', (cents(todayAfter) - cents(todayBefore)) / 100, -100);
  });
});
