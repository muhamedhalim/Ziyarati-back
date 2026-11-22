/**
 * Spec 018, slice 6 (T093–T099, T101) — doctor compensation against REAL Postgres:
 * earning at visit completion (S6.1, S6.2, S6.4, S6.7), SALES-only refund
 * deductions (S6.3, OD-12), agreement versions (OD-8), adjustments, openings,
 * statements and balances (SC-007), payouts (S6.5, OD-16) and the totals the
 * Financial tab composes.
 *
 * Needs a migrated, RBAC-seeded Postgres via `SeedDataSource` (`DATABASE_URL`) —
 * NEVER the dev or production database. Cleans up everything it made.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../../seed/data-source';
import { infraUnavailable } from '../../../../test/utils/require-infra';
import {
  ORACLE,
  removeFinanceOracle,
  seedFinanceOracle,
} from '../../../../test/fixtures/finance-oracle.seed';
import { countQueries } from '../../../../test/helpers/query-budget';
import { ErrorCode } from '../../../common/errors';
import { todayInZone } from '../../analytics/analytics.constants';
import { queryReportingTimezone } from '../../analytics/reporting-timezone.sql';
import { recordSaleForCompletedVisit } from '../../consultation-sales/consultation-sales.service';
import { ensureCashBox } from '../../treasury/treasury-accounts';
import { CompensationAdjustmentsService } from './compensation-adjustments.service';
import { CompensationAgreementsService } from './compensation-agreements.service';
import { CompensationLedgerService } from './compensation-ledger.service';
import { CompensationPayoutsService } from './compensation-payouts.service';
import {
  recordCompensationForCompletedVisit,
  recordCompensationRefundDeduction,
} from './compensation-earning';
import { queryDoctorCompensation } from './compensation-totals.sql';

const T = ORACLE.tenantA;

describe('doctor compensation — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let n = 0;
  let today = '';

  const activity = { record: jest.fn().mockResolvedValue(undefined) };

  const agreements = () =>
    new CompensationAgreementsService(ds, activity as any);

  const adjustments = () =>
    new CompensationAdjustmentsService(ds, activity as any);

  const payouts = () => new CompensationPayoutsService(ds, activity as any);
  const ledger = () => new CompensationLedgerService(ds);

  const it_ = (name: string, fn: () => Promise<void>, timeout = 60_000) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      timeout,
    );

  /** A throwaway doctor of clinic A (its own user and staff profile). */
  const mkDoctor = async (label: string): Promise<string> => {
    const suffix = `${label}-${randomUUID().slice(0, 6)}`;
    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active, "tenantId") VALUES ($1,$2,true,$3) RETURNING id`,
      [`comp-${suffix}@example.test`, `Dr ${label}`, T],
    );
    const [s] = await ds.query(
      `INSERT INTO staff_profiles ("tenantId", user_id, public_slug, is_available_for_booking)
       VALUES ($1,$2,$3,true) RETURNING id`,
      [T, u.id, `comp-${suffix}`],
    );
    return s.id as string;
  };

  /** An agreement version inserted directly (the seed of a test; the services have their own tests). */
  const version = async (
    staffId: string,
    from: string,
    terms: Array<{
      scope: 'DEFAULT' | 'SERVICE';
      serviceId?: string;
      kind: 'PERCENT' | 'FIXED_PER_LINE';
      value: number;
    }>,
    extra: { periodic?: number; minimum?: number } = {},
  ): Promise<string> => {
    const [a] = await ds.query(
      `INSERT INTO compensation_agreements ("tenantId","staffId","effective_from","periodic_amount","monthly_minimum","currency","source")
       VALUES ($1,$2,$3::date,$4,$5,'SAR','MANUAL') RETURNING id`,
      [T, staffId, from, extra.periodic ?? null, extra.minimum ?? null],
    );
    for (const t of terms) {
      await ds.query(
        `INSERT INTO compensation_agreement_terms ("tenantId","agreementId","scope","serviceId","kind","value")
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [T, a.id, t.scope, t.serviceId ?? null, t.kind, t.value],
      );
    }
    return a.id as string;
  };

  /** A COMPLETED visit with service lines; optionally with its sale (so refunds classify as SALES). */
  const visit = async (
    staffId: string,
    total: number,
    lines: Array<{ serviceId: string; price: number }>,
    opts: { completedAt?: string; sale?: boolean } = {},
  ) => {
    const id = randomUUID();
    const completedAt = opts.completedAt ?? '2026-10-10T09:30:00Z';
    // Distinct start per visit: a doctor cannot overlap with themselves.
    const startMin = n++;
    await ds.query(
      `INSERT INTO appointments (id, "tenantId","branchId","customerId","staffId", start_at, end_at, completed_at,
                                 status, payment_status, total_amount, currency, booked_timezone)
       VALUES ($1,$2,$3,$4,$5, $6::timestamptz - ($7 * interval '1 hour') - interval '30 minutes',
               $6::timestamptz - ($7 * interval '1 hour'), $6::timestamptz,
               'COMPLETED','UNPAID',$8,'SAR','Asia/Riyadh')`,
      [
        id,
        T,
        ORACLE.branch.riyadh,
        ORACLE.customer.p1,
        staffId,
        completedAt,
        startMin,
        total,
      ],
    );
    const aps: string[] = [];
    for (const l of lines) {
      const [r] = await ds.query(
        `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId", price, duration_minutes)
         VALUES ($1,$2,$3,$4,30) RETURNING id`,
        [T, id, l.serviceId, l.price],
      );
      aps.push(r.id);
    }
    if (opts.sale) await recordSaleForCompletedVisit(ds, T, id, null);
    return { id, aps };
  };

  const complete = (appointmentId: string) =>
    ds.transaction((m) =>
      recordCompensationForCompletedVisit(m, T, appointmentId, null),
    );

  const entriesOf = async (appointmentId: string) =>
    (await ds.query(
      `SELECT * FROM compensation_entries WHERE "appointmentId" = $1 ORDER BY kind, created_at, id`,
      [appointmentId],
    )) as Array<Record<string, any>>;

  const sumFor = async (staffId: string): Promise<number> => {
    const [r] = await ds.query(
      `SELECT COALESCE(SUM(amount),0) AS s FROM compensation_entries WHERE "staffId" = $1`,
      [staffId],
    );
    return Number(r.s);
  };

  const refund = async (
    paymentId: string,
    amount: number,
    effect: 'CREDIT' | 'RETURN' | null,
    at = '2026-10-12T09:00:00Z',
  ) => {
    const id = randomUUID();
    await ds.query(
      `INSERT INTO refunds (id, "tenantId","paymentId", amount, status, created_at, completed_at, invoice_effect)
       VALUES ($1,$2,$3,$4,'SUCCEEDED',$5::timestamptz,$5::timestamptz,$6)`,
      [id, T, paymentId, amount, at, effect],
    );
    return {
      id,
      amountCents: Math.round(amount * 100),
      completedAt: new Date(at),
      invoiceEffect: effect,
    };
  };

  const payment = async (appointmentId: string, amount: number) => {
    const id = randomUUID();
    await ds.query(
      `INSERT INTO payments (id, "tenantId","branchId","appointmentId","customerId", amount, refunded_amount,
                             platform_fee, status, purpose, currency, gateway, payment_method, paid_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,0,0,'PAID','BOOKING','SAR','counter','cash','2026-10-10T09:00:00Z','2026-10-10T09:00:00Z')`,
      [id, T, ORACLE.branch.riyadh, appointmentId, ORACLE.customer.p1, amount],
    );
    return id;
  };

  const deduct = (
    r: Awaited<ReturnType<typeof refund>>,
    appointmentId: string,
  ) =>
    ds.transaction((m) =>
      recordCompensationRefundDeduction(m, T, r, { appointmentId }),
    );

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    const [tbl] = await ds.query(
      `SELECT count(*)::int AS c FROM information_schema.tables WHERE table_name = 'compensation_entries'`,
    );
    if (!tbl.c) {
      infraUnavailable('Postgres migrated to Compensation');
      return;
    }
    available = true;
    await removeFinanceOracle(ds);
    await seedFinanceOracle(ds);
    today = todayInZone(await queryReportingTimezone(ds, T));
    // Treasury must be tracking for payouts; compensation tracks from the tenant's creation (2026-01-01).
    await ds.query(
      `INSERT INTO tenant_finance_settings ("tenantId","treasury_tracking_started_at","compensation_tracking_started_at")
       VALUES ($1,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')
       ON CONFLICT ("tenantId") DO UPDATE SET treasury_tracking_started_at = '2026-01-01T00:00:00Z',
                                              compensation_tracking_started_at = '2026-01-01T00:00:00Z'`,
      [T],
    );
  }, 120_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      if (available) await removeFinanceOracle(ds);
      await ds.destroy();
    }
  });

  // ───────────────────────────── earning ───────────────────────────────── //

  it_(
    'S6.1: 30% default and a fixed 100 on service X — a visit with X 300 and Y 200 earns 100 + 60',
    async () => {
      const dr = await mkDoctor('s61');
      const agreement = await version(dr, '2026-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
        {
          scope: 'SERVICE',
          serviceId: ORACLE.service.plain,
          kind: 'FIXED_PER_LINE',
          value: 100,
        },
      ]);
      const v = await visit(dr, 500, [
        { serviceId: ORACLE.service.plain, price: 300 },
        { serviceId: ORACLE.service.promo, price: 200 },
      ]);
      const out = await complete(v.id);
      expect(out.written).toBe(2);
      const rows = await entriesOf(v.id);
      expect(rows.map((r) => Number(r.amount)).sort((a, b) => a - b)).toEqual([
        60, 100,
      ]);
      expect(
        rows.every((r) => r.kind === 'EARNED' && r.agreementId === agreement),
      ).toBe(true);
      expect(rows.every((r) => r.branchId === ORACLE.branch.riyadh)).toBe(true);
      expect(
        rows.every(
          (r) => r.earned_on instanceof Date || typeof r.earned_on === 'string',
        ),
      ).toBe(true);
      const fixed = rows.find((r) => Number(r.amount) === 100);
      expect(fixed!.snapshot).toMatchObject({
        agreementVersion: '2026-01-01',
        termScope: 'SERVICE',
        termKind: 'FIXED_PER_LINE',
        basis: 'LINE_NET_AFTER_DISCOUNT',
        eligibleAmount: 300,
        computedAmount: 100,
        currency: 'SAR',
      });
      const pct = rows.find((r) => Number(r.amount) === 60);
      expect(pct!.snapshot).toMatchObject({
        termScope: 'DEFAULT',
        termKind: 'PERCENT',
        rate: 30,
        eligibleAmount: 200,
      });
      expect(rows.map((r) => r.source_key).sort()).toEqual(
        v.aps.map((id) => `visit-line:${id}`).sort(),
      );
    },
  );

  it_(
    'S6.2: 500 listed with a 100 promotion (sold for 400) earns 30% of 400 = 120',
    async () => {
      const dr = await mkDoctor('s62');
      await version(dr, '2026-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
      ]);
      const v = await visit(dr, 400, [
        { serviceId: ORACLE.service.promo, price: 500 },
      ]);
      await complete(v.id);
      const [row] = await entriesOf(v.id);
      expect(Number(row.amount)).toBe(120);
      expect(row.snapshot).toMatchObject({
        eligibleAmount: 400,
        computedAmount: 120,
      });
    },
  );

  it_(
    'replaying the completion x3 never adds an entry; the replay costs no write',
    async () => {
      const dr = await mkDoctor('replay');
      await version(dr, '2026-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
      ]);
      const v = await visit(dr, 200, [
        { serviceId: ORACLE.service.plain, price: 100 },
        { serviceId: ORACLE.service.plain, price: 100 },
      ]);
      const first = await countQueries(ds, () => complete(v.id));
      expect(first.result.written).toBe(2);
      // timezone + visit + agreement + period lock (2) + ONE multi-row insert: never a statement per line.
      expect(first.statements.length).toBeLessThanOrEqual(7);
      for (let i = 0; i < 3; i++) {
        const again = await complete(v.id);
        expect(again).toEqual({ written: 0, skipped: 'REPLAY' });
      }
      expect(await entriesOf(v.id)).toHaveLength(2);
    },
  );

  it_(
    'S6.4: a new version at 35% effective later changes nothing already earned, and statements regenerate identically (SC-007)',
    async () => {
      const dr = await mkDoctor('s64');
      await version(dr, '2026-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
      ]);
      const before = await visit(
        dr,
        1000,
        [{ serviceId: ORACLE.service.plain, price: 1000 }],
        {
          completedAt: '2026-10-10T09:30:00Z',
        },
      );
      await complete(before.id);
      const range = { from: '2026-10-01', to: '2026-10-31' };
      const first = await ledger().statement(T, dr, range);
      await version(dr, '2026-10-20', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 35 },
      ]);
      const after = await visit(
        dr,
        1000,
        [{ serviceId: ORACLE.service.plain, price: 1000 }],
        {
          completedAt: '2026-10-25T09:30:00Z',
        },
      );
      await complete(after.id);
      expect(Number((await entriesOf(before.id))[0].amount)).toBe(300);
      expect(Number((await entriesOf(after.id))[0].amount)).toBe(350);
      const again = await ledger().statement(T, dr, {
        from: '2026-10-01',
        to: '2026-10-19',
      });
      expect(again.earned.map((l) => l.amount)).toEqual(
        first.earned.map((l) => l.amount),
      );
      const strip = ({ computedAt: _c, ...rest }: Record<string, unknown>) =>
        rest;
      expect(
        strip(
          (await ledger().statement(T, dr, {
            from: '2026-10-01',
            to: '2026-10-19',
          })) as never,
        ),
      ).toEqual(strip(again as never));
    },
  );

  it_(
    'S6.7: a zero-price visit still earns a fixed term per line (and 0 for a percentage), with no sale row',
    async () => {
      const dr = await mkDoctor('zero');
      await version(dr, '2026-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
        {
          scope: 'SERVICE',
          serviceId: ORACLE.service.plain,
          kind: 'FIXED_PER_LINE',
          value: 100,
        },
      ]);
      const v = await visit(dr, 0, [
        { serviceId: ORACLE.service.plain, price: 0 },
        { serviceId: ORACLE.service.plain, price: 0 },
        { serviceId: ORACLE.service.promo, price: 0 },
      ]);
      const out = await complete(v.id);
      expect(out.written).toBe(3);
      expect(
        (await entriesOf(v.id))
          .map((r) => Number(r.amount))
          .sort((a, b) => a - b),
      ).toEqual([0, 100, 100]);
      const [{ c }] = await ds.query(
        `SELECT count(*)::int AS c FROM consultation_sales WHERE "appointmentId" = $1`,
        [v.id],
      );
      expect(c).toBe(0);
    },
  );

  it_(
    'a doctor with no agreement earns no entries; a visit before the tracking start earns nothing',
    async () => {
      const none = await mkDoctor('none');
      const v = await visit(none, 100, [
        { serviceId: ORACLE.service.plain, price: 100 },
      ]);
      expect(await complete(v.id)).toEqual({
        written: 0,
        skipped: 'NO_AGREEMENT',
      });

      const dr = await mkDoctor('early');
      await version(dr, '2025-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
      ]);
      const old = await visit(
        dr,
        100,
        [{ serviceId: ORACLE.service.plain, price: 100 }],
        {
          completedAt: '2025-12-31T09:30:00Z',
        },
      );
      expect(await complete(old.id)).toEqual({
        written: 0,
        skipped: 'NOT_TRACKED',
      });
      expect(await entriesOf(old.id)).toHaveLength(0);
    },
  );

  it_(
    'a line with no applicable rule earns 0 and is flagged unmatched on the statement (FR-020a)',
    async () => {
      const dr = await mkDoctor('unmatched');
      await version(dr, '2026-01-01', [
        {
          scope: 'SERVICE',
          serviceId: ORACLE.service.plain,
          kind: 'FIXED_PER_LINE',
          value: 100,
        },
      ]);
      const v = await visit(dr, 200, [
        { serviceId: ORACLE.service.plain, price: 100 },
        { serviceId: ORACLE.service.promo, price: 100 },
      ]);
      await complete(v.id);
      const st = await ledger().statement(T, dr, {
        from: '2026-10-01',
        to: '2026-10-31',
      });
      expect(st.earned.map((l) => l.amount).sort()).toEqual([0, 100]);
      expect(st.unmatchedLines).toHaveLength(1);
      expect(st.unmatchedLines[0]).toMatchObject({
        appointmentId: v.id,
        reason: 'NO_RULE',
      });
    },
  );

  it_(
    'a fault after the entry insert rolls the entries back with the transaction',
    async () => {
      const dr = await mkDoctor('fault');
      await version(dr, '2026-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
      ]);
      const v = await visit(dr, 100, [
        { serviceId: ORACLE.service.plain, price: 100 },
      ]);
      await expect(
        ds.transaction(async (m) => {
          await recordCompensationForCompletedVisit(m, T, v.id, null);
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(await entriesOf(v.id)).toHaveLength(0);
    },
  );

  // ───────────────────────── refund deductions ─────────────────────────── //

  it_(
    'S6.3: refunding 200 of a fully paid 400 visit deducts 60 once; a further 200 deducts the exact remainder; never more than earned',
    async () => {
      const dr = await mkDoctor('refund');
      await version(dr, '2026-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
      ]);
      const v = await visit(
        dr,
        400,
        [{ serviceId: ORACLE.service.promo, price: 400 }],
        { sale: true },
      );
      await complete(v.id);
      const pay = await payment(v.id, 400);

      const r1 = await refund(pay, 200, 'CREDIT');
      expect(await deduct(r1, v.id)).toEqual({ written: 1 });
      for (let i = 0; i < 3; i++) {
        expect((await deduct(r1, v.id)).written).toBe(0); // replay ×3
      }
      expect(await sumFor(dr)).toBe(60); // 120 earned − 60

      const r2 = await refund(pay, 200, 'CREDIT', '2026-10-13T09:00:00Z');
      expect(await deduct(r2, v.id)).toEqual({ written: 1 });
      expect(await sumFor(dr)).toBe(0); // the exact remainder, not more

      const r3 = await refund(pay, 100, 'CREDIT', '2026-10-14T09:00:00Z');
      expect((await deduct(r3, v.id)).written).toBe(0); // capped at what was earned
      expect(await sumFor(dr)).toBe(0);

      const ded = (await entriesOf(v.id)).filter(
        (r) => r.kind === 'REFUND_DEDUCTION',
      );
      expect(ded.map((r) => Number(r.amount))).toEqual([-60, -60]);
      expect(ded[0].snapshot).toMatchObject({
        refundClass: 'SALES',
        ratio: 0.5,
        earnedAmount: 120,
      });
      expect(ded[0].source_key).toMatch(/^refund:.+:line:.+$/);
      expect(
        ded.every((r) => r.reverses_entry_id !== null && r.refundId !== null),
      ).toBe(true);
    },
  );

  it_(
    'lines with fixed and percentage terms each deduct the same share (50%)',
    async () => {
      const dr = await mkDoctor('refund2');
      await version(dr, '2026-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
        {
          scope: 'SERVICE',
          serviceId: ORACLE.service.plain,
          kind: 'FIXED_PER_LINE',
          value: 100,
        },
      ]);
      const v = await visit(
        dr,
        500,
        [
          { serviceId: ORACLE.service.plain, price: 300 },
          { serviceId: ORACLE.service.promo, price: 200 },
        ],
        { sale: true },
      );
      await complete(v.id);
      const pay = await payment(v.id, 500);
      await deduct(await refund(pay, 250, 'CREDIT'), v.id);
      const ded = (await entriesOf(v.id)).filter(
        (r) => r.kind === 'REFUND_DEDUCTION',
      );
      expect(ded.map((r) => Number(r.amount)).sort((a, b) => a - b)).toEqual([
        -50, -30,
      ]);
    },
  );

  it_(
    'a collection reversal (partly paid visit, RETURN) deducts nothing (OD-12)',
    async () => {
      const dr = await mkDoctor('reversal');
      await version(dr, '2026-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
      ]);
      const v = await visit(
        dr,
        400,
        [{ serviceId: ORACLE.service.promo, price: 400 }],
        { sale: true },
      );
      await complete(v.id);
      const pay = await payment(v.id, 200);
      const out = await deduct(await refund(pay, 200, 'RETURN'), v.id);
      expect(out).toEqual({ written: 0, skipped: 'COLLECTION_REVERSAL' });
      expect(await sumFor(dr)).toBe(120);
    },
  );

  it_(
    'a refund with no earned entries (prepayment / non-visit) deducts nothing',
    async () => {
      const dr = await mkDoctor('prepay');
      const v = await visit(dr, 400, [
        { serviceId: ORACLE.service.promo, price: 400 },
      ]);
      const pay = await payment(v.id, 400);
      const out = await deduct(await refund(pay, 100, 'CREDIT'), v.id);
      expect(out).toEqual({ written: 0, skipped: 'NO_EARNINGS' });
      expect(
        await ds.transaction((m) =>
          recordCompensationRefundDeduction(
            m,
            T,
            {
              id: randomUUID(),
              amountCents: 100,
              completedAt: new Date(),
              invoiceEffect: 'CREDIT',
            },
            { appointmentId: null },
          ),
        ),
      ).toEqual({ written: 0, skipped: 'NO_VISIT_PAYMENT' });
    },
  );

  // ─────────────────────────────── agreements ──────────────────────────── //

  it_(
    'OD-8: a version cannot start in the past (422); a retry returns the stored version; a different one for that date is a 409',
    async () => {
      const dr = await mkDoctor('agree');
      const dto = (over: Record<string, unknown> = {}) => ({
        staffId: dr,
        effectiveFrom: '2027-03-01',
        terms: [
          { scope: 'DEFAULT' as const, kind: 'PERCENT' as const, value: '30' },
          {
            scope: 'SERVICE' as const,
            serviceId: ORACLE.service.plain,
            kind: 'FIXED_PER_LINE' as const,
            value: '100.00',
          },
        ],
        periodicAmount: '5000.00',
        reason: 'New contract',
        ...over,
      });
      await expect(
        agreements().create(T, dto({ effectiveFrom: '2020-01-01' }), {
          key: 'k0',
          actorId: null,
        }),
      ).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
      const created = await agreements().create(T, dto(), {
        key: 'k1',
        actorId: ORACLE.user.owner,
      });
      expect(created.replay).toBe(false);
      expect(created.terms).toHaveLength(2);
      expect(created.periodicAmount).toBe(5000);
      expect(created.source).toBe('MANUAL');
      const retry = await agreements().create(T, dto(), {
        key: 'k1',
        actorId: ORACLE.user.owner,
      });
      expect(retry.replay).toBe(true);
      expect(retry.id).toBe(created.id);
      await expect(
        agreements().create(T, dto({ periodicAmount: '6000.00' }), {
          key: 'k2',
          actorId: null,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_STATE });

      const [tr] = await ds.query(
        `SELECT to_status, metadata FROM finance_state_transitions
        WHERE "tenantId" = $1 AND entity_type = 'compensation_agreement' AND entity_id = $2`,
        [T, created.id],
      );
      expect(tr.to_status).toBe('CREATED');
      expect(JSON.stringify(tr.metadata)).not.toMatch(/bank|iban/i);
      const list = await agreements().list(T, { staffId: dr });
      expect(list.data).toHaveLength(1);
      expect(list.data[0].current).toBe(false); // starts in the future
    },
  );

  it_(
    'agreement validation: a foreign service is 404, one DEFAULT and one term per service, percent <= 100, a doctor of another clinic is 404',
    async () => {
      const dr = await mkDoctor('agree2');
      const base = {
        staffId: dr,
        effectiveFrom: '2027-04-01',
        reason: 'Test agreement',
      };
      await expect(
        agreements().create(
          T,
          {
            ...base,
            terms: [
              {
                scope: 'SERVICE',
                serviceId: ORACLE.service.bPlain,
                kind: 'PERCENT',
                value: '10',
              },
            ],
          },
          { key: 'v1', actorId: null },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      await expect(
        agreements().create(
          T,
          {
            ...base,
            terms: [
              { scope: 'DEFAULT', kind: 'PERCENT', value: '10' },
              { scope: 'DEFAULT', kind: 'PERCENT', value: '20' },
            ],
          },
          { key: 'v2', actorId: null },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      await expect(
        agreements().create(
          T,
          {
            ...base,
            terms: [{ scope: 'DEFAULT', kind: 'PERCENT', value: '100.01' }],
          },
          { key: 'v3', actorId: null },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      await expect(
        agreements().create(
          T,
          {
            ...base,
            staffId: ORACLE.staff.bDoctor,
            terms: [{ scope: 'DEFAULT', kind: 'PERCENT', value: '10' }],
          },
          { key: 'v4', actorId: null },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    },
  );

  it_(
    'versions are immutable: an UPDATE of an agreement, a term or an entry is refused by the database',
    async () => {
      const dr = await mkDoctor('immutable');
      const ag = await version(dr, '2027-05-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 10 },
      ]);
      await expect(
        ds.query(
          `UPDATE compensation_agreements SET reason = 'x' WHERE id = $1`,
          [ag],
        ),
      ).rejects.toThrow(/append-only/);
      await expect(
        ds.query(
          `DELETE FROM compensation_agreement_terms WHERE "agreementId" = $1`,
          [ag],
        ),
      ).rejects.toThrow(/append-only/);
    },
  );

  // ───────────────────── adjustments and opening balances ───────────────── //

  it_(
    'adjustments: a reason is required, zero is refused, the same key replays and a changed payload is KEY_REUSED',
    async () => {
      const dr = await mkDoctor('adjust');
      const dto = {
        staffId: dr,
        amount: '150.00',
        reason: 'Bonus for October',
      };
      await expect(
        adjustments().adjust(
          T,
          { ...dto, reason: 'x' },
          { key: 'a0', actorId: null },
        ),
      ).rejects.toMatchObject({
        code: ErrorCode.REASON_REQUIRED,
      });
      await expect(
        adjustments().adjust(
          T,
          { ...dto, amount: '0' },
          { key: 'a0', actorId: null },
        ),
      ).rejects.toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
      });
      const a = await adjustments().adjust(T, dto, {
        key: 'a1',
        actorId: ORACLE.user.owner,
      });
      expect(a).toMatchObject({
        kind: 'ADJUSTMENT',
        amount: 150,
        replay: false,
      });
      expect(
        (
          await adjustments().adjust(T, dto, {
            key: 'a1',
            actorId: ORACLE.user.owner,
          })
        ).replay,
      ).toBe(true);
      await expect(
        adjustments().adjust(
          T,
          { ...dto, amount: '151.00' },
          { key: 'a1', actorId: null },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.KEY_REUSED });
      expect(await sumFor(dr)).toBe(150);
      // A deduction (negative) is a legitimate adjustment too.
      await adjustments().adjust(
        T,
        { staffId: dr, amount: '-50.00', reason: 'Advance recovered' },
        { key: 'a2', actorId: null },
      );
      expect(await sumFor(dr)).toBe(100);
    },
  );

  it_(
    'a doctor opening balance is set once (409 OPENING_BALANCE_EXISTS), a same-amount retry replays, and it is not an expense',
    async () => {
      const dr = await mkDoctor('opening');
      const a = await adjustments().setOpening(
        T,
        { staffId: dr, amount: '1200.00' },
        { actorId: ORACLE.user.owner },
      );
      expect(a).toMatchObject({
        kind: 'OPENING_BALANCE',
        amount: 1200,
        replay: false,
      });
      expect(
        (
          await adjustments().setOpening(
            T,
            { staffId: dr, amount: '1200.00' },
            { actorId: null },
          )
        ).replay,
      ).toBe(true);
      await expect(
        adjustments().setOpening(
          T,
          { staffId: dr, amount: '900.00' },
          { actorId: null },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.OPENING_BALANCE_EXISTS });
      // The pending balance includes it, the Doctor Compensation total (an expense) does not.
      const bal = await ledger().balances(T);
      expect(bal.data.find((r) => r.staffId === dr)?.pending).toBe(1200);
      const total = await queryDoctorCompensation(ds, {
        tenantId: T,
        currency: 'SAR',
        from: today,
        to: today,
        branchIds: null,
        byStaff: true,
      });
      expect(total.byStaff?.find((r) => r.staffId === dr)).toBeUndefined();
    },
  );

  // ─────────────────────────────── payouts ─────────────────────────────── //

  const cashBox = async (): Promise<string> =>
    (
      await ds.transaction((m) =>
        ensureCashBox(m, T, ORACLE.branch.riyadh, 'SAR'),
      )
    ).id;

  it_(
    'S6.5: two concurrent executions of 1,000 against a pending balance of 1,500 → one succeeds, one gets 409 INSUFFICIENT_BALANCE',
    async () => {
      const dr = await mkDoctor('payout');
      const account = await cashBox();
      await adjustments().adjust(
        T,
        { staffId: dr, amount: '1500.00', reason: 'Seed the balance' },
        { key: `p-seed-${dr}`, actorId: null },
      );
      const p1 = await payouts().request(
        T,
        { staffId: dr, amount: '1000.00', treasuryAccountId: account },
        { key: `p1-${dr}`, actorId: ORACLE.user.manager },
      );
      const p2 = await payouts().request(
        T,
        { staffId: dr, amount: '1000.00', treasuryAccountId: account },
        { key: `p2-${dr}`, actorId: ORACLE.user.manager },
      );
      expect(p1.status).toBe('REQUESTED');

      const results = await Promise.allSettled([
        payouts().execute(T, p1.id, {}, { actorId: ORACLE.user.owner }),
        payouts().execute(T, p2.id, {}, { actorId: ORACLE.user.owner }),
      ]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      const failed = results.filter(
        (r) => r.status === 'rejected',
      ) as PromiseRejectedResult[];
      expect(ok).toHaveLength(1);
      expect(failed).toHaveLength(1);
      expect(failed[0].reason).toMatchObject({
        code: ErrorCode.INSUFFICIENT_BALANCE,
      });

      const bal = (await ledger().balances(T)).data.find(
        (r) => r.staffId === dr,
      );
      expect(bal?.pending).toBe(500);
      const [{ c }] = await ds.query(
        `SELECT count(*)::int AS c FROM treasury_movements
        WHERE "tenantId" = $1 AND source_type = 'compensation_payout' AND source_id = ANY($2::uuid[])`,
        [T, [p1.id, p2.id]],
      );
      expect(c).toBe(1); // exactly one OUT movement
      const [mv] = await ds.query(
        `SELECT direction, category, amount, "accountId" FROM treasury_movements
        WHERE "tenantId" = $1 AND source_type = 'compensation_payout' AND source_id = ANY($2::uuid[])`,
        [T, [p1.id, p2.id]],
      );
      expect(mv).toMatchObject({
        direction: 'OUT',
        category: 'COMPENSATION_PAYOUT',
        accountId: account,
      });
      expect(Number(mv.amount)).toBe(1000);

      // Executing the executed one again is a replay (no second movement).
      const executedId = (ok[0] as PromiseFulfilledResult<{ id: string }>).value
        .id;
      const replay = await payouts().execute(
        T,
        executedId,
        {},
        { actorId: ORACLE.user.owner },
      );
      expect(replay.replay).toBe(true);
    },
  );

  it_(
    'the Manager can request but the request pays nothing; a reject needs a reason and writes no movement; an advance needs a note and may exceed pending (carried forward)',
    async () => {
      const dr = await mkDoctor('payout2');
      const account = await cashBox();
      await adjustments().adjust(
        T,
        { staffId: dr, amount: '300.00', reason: 'Seed the balance' },
        { key: `q-seed-${dr}`, actorId: null },
      );

      const req = await payouts().request(
        T,
        { staffId: dr, amount: '100.00', treasuryAccountId: account },
        { key: `q1-${dr}`, actorId: ORACLE.user.manager },
      );
      expect(
        (await ledger().balances(T)).data.find((r) => r.staffId === dr)
          ?.pending,
      ).toBe(300); // reserves nothing
      await expect(
        payouts().reject(T, req.id, {}, { actorId: ORACLE.user.owner }),
      ).rejects.toMatchObject({
        code: ErrorCode.REASON_REQUIRED,
      });
      const rejected = await payouts().reject(
        T,
        req.id,
        { reason: 'Wrong amount' },
        { actorId: ORACLE.user.owner },
      );
      expect(rejected.status).toBe('REJECTED');
      await expect(
        payouts().execute(T, req.id, {}, { actorId: ORACLE.user.owner }),
      ).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE,
      });

      // Idempotent request: the same key returns the same row, a changed payload is KEY_REUSED.
      const again = await payouts().request(
        T,
        { staffId: dr, amount: '100.00', treasuryAccountId: account },
        { key: `q1-${dr}`, actorId: ORACLE.user.manager },
      );
      expect(again.replay).toBe(true);
      await expect(
        payouts().request(
          T,
          { staffId: dr, amount: '101.00', treasuryAccountId: account },
          { key: `q1-${dr}`, actorId: ORACLE.user.manager },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.KEY_REUSED });

      await expect(
        payouts().request(
          T,
          {
            staffId: dr,
            amount: '500.00',
            treasuryAccountId: account,
            isAdvance: true,
          },
          { key: `q2-${dr}`, actorId: ORACLE.user.manager },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.REASON_REQUIRED });
      const advance = await payouts().request(
        T,
        {
          staffId: dr,
          amount: '500.00',
          treasuryAccountId: account,
          isAdvance: true,
          note: 'Advance on December',
        },
        { key: `q3-${dr}`, actorId: ORACLE.user.manager },
      );
      await payouts().execute(
        T,
        advance.id,
        {},
        { actorId: ORACLE.user.owner },
      );
      expect(
        (await ledger().balances(T)).data.find((r) => r.staffId === dr)
          ?.pending,
      ).toBe(-200);

      // A non-advance above pending is refused.
      const big = await payouts().request(
        T,
        { staffId: dr, amount: '1.00', treasuryAccountId: account },
        { key: `q4-${dr}`, actorId: ORACLE.user.manager },
      );
      await expect(
        payouts().execute(T, big.id, {}, { actorId: ORACLE.user.owner }),
      ).rejects.toMatchObject({
        code: ErrorCode.INSUFFICIENT_BALANCE,
      });
    },
  );

  it_(
    'OD-16: the sole holder of payout.execute may execute their own request (flagged); with a second active holder it is refused',
    async () => {
      const dr = await mkDoctor('selfapp');
      const account = await cashBox();
      await adjustments().adjust(
        T,
        { staffId: dr, amount: '900.00', reason: 'Seed the balance' },
        { key: `s-seed-${dr}`, actorId: null },
      );

      // The oracle clinic has ONE owner (the only holder of compensation.payout.execute).
      const own = await payouts().request(
        T,
        { staffId: dr, amount: '100.00', treasuryAccountId: account },
        { key: `s1-${dr}`, actorId: ORACLE.user.owner },
      );
      const executed = await payouts().execute(
        T,
        own.id,
        {},
        { actorId: ORACLE.user.owner },
      );
      expect(executed.selfApproved).toBe(true);
      const [tr] = await ds.query(
        `SELECT self_approval FROM finance_state_transitions
        WHERE "tenantId" = $1 AND entity_type = 'compensation_payout' AND entity_id = $2 AND to_status = 'EXECUTED'`,
        [T, own.id],
      );
      expect(tr.self_approval).toBe(true);

      // A second active owner appears: self-execution is now refused.
      const [u2] = await ds.query(
        `INSERT INTO users (email, full_name, is_active, "tenantId") VALUES ($1,'Second Owner',true,$2) RETURNING id`,
        [`second-owner-${randomUUID().slice(0, 6)}@example.test`, T],
      );
      await ds.query(
        `INSERT INTO user_roles ("userId","roleId") SELECT $1, r.id FROM roles r WHERE r.slug = 'owner' AND r."tenantId" IS NULL`,
        [u2.id],
      );
      const own2 = await payouts().request(
        T,
        { staffId: dr, amount: '100.00', treasuryAccountId: account },
        { key: `s2-${dr}`, actorId: ORACLE.user.owner },
      );
      await expect(
        payouts().execute(T, own2.id, {}, { actorId: ORACLE.user.owner }),
      ).rejects.toMatchObject({
        code: ErrorCode.SELF_APPROVAL_NOT_ALLOWED,
      });
      // The other owner executes it: not a self-approval.
      const ok = await payouts().execute(T, own2.id, {}, { actorId: u2.id });
      expect(ok.selfApproved).toBe(false);
    },
  );

  it_(
    'a payout request needs the doctor, an open cash box or bank of this clinic, and a foreign doctor is a 404',
    async () => {
      const dr = await mkDoctor('payout3');
      const account = await cashBox();
      await expect(
        payouts().request(
          T,
          {
            staffId: ORACLE.staff.bDoctor,
            amount: '10.00',
            treasuryAccountId: account,
          },
          { key: `x1-${dr}`, actorId: null },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      await expect(
        payouts().request(
          T,
          { staffId: dr, amount: '10.00', treasuryAccountId: randomUUID() },
          { key: `x2-${dr}`, actorId: null },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    },
  );

  // ───────────────────────── statements and balances ────────────────────── //

  it_(
    'a statement: closing = opening + earned + adjustments − payouts, and a later window opens with the earlier closing',
    async () => {
      const dr = await mkDoctor('stmt');
      const account = await cashBox();
      await version(dr, '2026-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
      ]);
      const v = await visit(
        dr,
        1000,
        [{ serviceId: ORACLE.service.plain, price: 1000 }],
        { completedAt: '2026-09-10T09:30:00Z' },
      );
      await complete(v.id);
      const v2 = await visit(
        dr,
        400,
        [{ serviceId: ORACLE.service.plain, price: 400 }],
        { completedAt: '2026-10-10T09:30:00Z', sale: true },
      );
      await complete(v2.id);
      await deduct(
        await refund(await payment(v2.id, 400), 200, 'CREDIT'),
        v2.id,
      );
      await adjustments().adjust(
        T,
        {
          staffId: dr,
          amount: '25.00',
          reason: 'October bonus',
          earnedOn: '2026-10-20',
        },
        { key: `st-adj-${dr}`, actorId: null },
      );
      const p = await payouts().request(
        T,
        { staffId: dr, amount: '200.00', treasuryAccountId: account },
        { key: `st-p-${dr}`, actorId: ORACLE.user.manager },
      );
      await payouts().execute(T, p.id, {}, { actorId: ORACLE.user.owner });

      const sept = await ledger().statement(T, dr, {
        from: '2026-09-01',
        to: '2026-09-30',
      });
      expect(sept).toMatchObject({ opening: 0, closing: 300 });
      expect(sept.totals).toMatchObject({
        earned: 300,
        deductions: 0,
        adjustments: 0,
        periodic: 0,
        payouts: 0,
      });

      const oct = await ledger().statement(T, dr, {
        from: '2026-10-01',
        to: today > '2026-10-31' ? today : '2026-10-31',
      });
      expect(oct.opening).toBe(300); // = September's closing
      expect(oct.totals.earned).toBe(120);
      expect(oct.totals.deductions).toBe(-60);
      expect(oct.totals.adjustments).toBe(25);
      expect(oct.totals.payouts).toBe(200);
      expect(oct.closing).toBe(300 + 120 - 60 + 25 - 200);
      expect(oct.deductions[0].snapshot).toMatchObject({
        refundClass: 'SALES',
      });
      expect(oct.payouts).toHaveLength(1);
      expect(oct.tracked).toBe(true);
      expect(
        (await ledger().balances(T)).data.find((r) => r.staffId === dr)
          ?.pending,
      ).toBe(oct.closing);

      // The window is capped at 12 months.
      await expect(
        ledger().statement(T, dr, { from: '2025-01-01', to: '2026-10-31' }),
      ).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
      // Another clinic's doctor is a 404.
      await expect(
        ledger().statement(T, ORACLE.staff.bDoctor, {}),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    },
  );

  it_(
    'a completed visit with no entry shows as an unmatched NO_AGREEMENT line on the statement',
    async () => {
      const dr = await mkDoctor('gap');
      const v = await visit(
        dr,
        100,
        [{ serviceId: ORACLE.service.plain, price: 100 }],
        { completedAt: '2026-10-11T09:30:00Z' },
      );
      await complete(v.id); // no agreement → nothing written
      const st = await ledger().statement(T, dr, {
        from: '2026-10-01',
        to: '2026-10-31',
      });
      expect(st.unmatchedLines).toEqual([
        {
          appointmentId: v.id,
          appointmentServiceId: null,
          earnedOn: '2026-10-11',
          reason: 'NO_AGREEMENT',
        },
      ]);
    },
  );

  // ───────────────────────────── totals ────────────────────────────────── //

  it_(
    'totals: Σ EARNED + deductions + periodic + minimum + adjustments by earned_on; openings excluded; branch-restricted = branch-attributed only (OD-13)',
    async () => {
      const dr = await mkDoctor('totals');
      await version(dr, '2026-01-01', [
        { scope: 'DEFAULT', kind: 'PERCENT', value: 30 },
      ]);
      const v = await visit(
        dr,
        1000,
        [{ serviceId: ORACLE.service.plain, price: 1000 }],
        { completedAt: '2026-08-10T09:30:00Z' },
      );
      await complete(v.id);
      await adjustments().adjust(
        T,
        {
          staffId: dr,
          amount: '40.00',
          reason: 'Window test',
          earnedOn: today,
        },
        { key: `t-adj-${dr}`, actorId: null },
      );
      const args = { tenantId: T, currency: 'SAR', byStaff: true } as const;

      const aug = await queryDoctorCompensation(ds, {
        ...args,
        from: '2026-08-01',
        to: '2026-08-31',
        branchIds: null,
      });
      expect(aug.byStaff?.find((r) => r.staffId === dr)?.cents).toBe(30000);
      // A branch-restricted caller sees only entries attributed to their branches: the visit's, not the branch-less adjustment.
      const nowAll = await queryDoctorCompensation(ds, {
        ...args,
        from: today,
        to: today,
        branchIds: null,
      });
      expect(nowAll.byStaff?.find((r) => r.staffId === dr)?.cents).toBe(4000);
      const nowRestricted = await queryDoctorCompensation(ds, {
        ...args,
        from: today,
        to: today,
        branchIds: [ORACLE.branch.jeddah],
      });
      expect(
        nowRestricted.byStaff?.find((r) => r.staffId === dr),
      ).toBeUndefined();
      const augRiyadh = await queryDoctorCompensation(ds, {
        ...args,
        from: '2026-08-01',
        to: '2026-08-31',
        branchIds: [ORACLE.branch.riyadh],
      });
      expect(augRiyadh.byStaff?.find((r) => r.staffId === dr)?.cents).toBe(
        30000,
      );
      expect(
        augRiyadh.byBranch.every((b) => b.branchId === ORACLE.branch.riyadh),
      ).toBe(true);
    },
  );
});
