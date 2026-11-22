/**
 * Spec 018, US7 (tasks T109–T115) — the month close over HTTP against real PostgreSQL (the
 * real `AppModule`, guards, advisory locks): quickstart S7.1–S7.5, US7 AC1–AC6, US3 AC3 and
 * AC10 (period terms), closed-month immutability (SC-009), concurrency (two closes; a write
 * waiting for a running close), permissions, branch scope and tenant isolation.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { createLimitedActor } from './utils/limited-actor';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { PERMISSION } from '../src/rbac/rbac.constants';
import { lockPeriodExclusive } from '../src/modules/finance-periods/period-lock';

const API = '/api/v1';

/** `YYYY-MM` of the month `back` months before the current UTC month. */
const monthsAgo = (back: number): string => {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
  return d.toISOString().slice(0, 7);
};
const lastDayOf = (period: string): string => {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Month close — HTTP e2e (spec 018 T109–T115)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchId: string;
  let staffId: string;
  let categoryId: string;
  let reader: { userId: string; token: string };
  let branchLimited: { userId: string; token: string };

  const M2 = monthsAgo(2);
  const M1 = monthsAgo(1);
  const M0 = monthsAgo(0);

  const http = () => request(e2e.app.getHttpServer());
  const post = (tok: string, url: string, body: object = {}, key?: string) => {
    const r = http()
      .post(`${API}${url}`)
      .set(...authHeader(tok));
    if (key) r.set('Idempotency-Key', key);
    return r.send(body);
  };
  const get = (tok: string, url: string) =>
    http()
      .get(`${API}${url}`)
      .set(...authHeader(tok));
  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);
  const k = () => `k-${randomUUID()}`;
  const codeOf = (res: request.Response) => res.body.code ?? res.body.error?.code;

  const close = (tok: string, period: string, key = k()) =>
    post(tok, `/finance/periods/${period}/close`, {}, key);
  const reopen = (tok: string, period: string, body: object, key = k()) =>
    post(tok, `/finance/periods/${period}/reopen`, body, key);
  const summary = (tok: string, period: string) =>
    get(
      tok,
      `/analytics/finance/summary?from=${period}-01&to=${lastDayOf(period)}`,
    );
  const entries = (tenantId: string, period: string, kind: string) =>
    q(
      `SELECT amount::numeric AS amount, earned_on::text AS earned_on FROM compensation_entries
        WHERE "tenantId" = $1 AND "period" = $2 AND kind = $3`,
      [tenantId, period, kind],
    );

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'pc-owner');
    foreign = await createOwnerFixture(e2e, 'pc-foreign');

    branchId = await e2e.dataSource
      .getRepository(Branch)
      .save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: owner.tenantId } as Tenant,
          name: 'Close Branch',
          timezone: 'UTC',
          is_active: true,
        }),
      )
      .then((b) => b.id);

    // Both capabilities are tracked from the first day of M2, so M2 and M1 are closable.
    await get(owner.token, '/finance/settings').expect(200);
    await q(
      `UPDATE tenant_finance_settings
          SET treasury_tracking_started_at = $2, compensation_tracking_started_at = $2
        WHERE "tenantId" = $1`,
      [owner.tenantId, `${M2}-01T00:00:00Z`],
    );

    const doctorUser = await e2e.dataSource.getRepository(User).save(
      e2e.dataSource.getRepository(User).create({
        tenant: { id: owner.tenantId } as Tenant,
        email: `pc-doc-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'Period Doctor',
        is_active: true,
      }),
    );
    staffId = (
      await e2e.dataSource.getRepository(StaffProfile).save(
        e2e.dataSource.getRepository(StaffProfile).create({
          public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
          tenant: { id: owner.tenantId } as Tenant,
          user: { id: doctorUser.id } as User,
          title: 'Period Doctor',
          is_available_for_booking: true,
        }),
      )
    ).id;
    // An agreement in force for the whole of M2 (the API only accepts today-or-later dates, OD-8).
    const [agreement] = await q(
      `INSERT INTO compensation_agreements
         ("tenantId", "staffId", "effective_from", "periodic_amount", "monthly_minimum", "currency", "reason")
       VALUES ($1, $2, $3::date, 1000, 3000, 'SAR', 'e2e') RETURNING id`,
      [owner.tenantId, staffId, `${M2}-01`],
    );
    await q(
      `INSERT INTO compensation_agreement_terms ("tenantId", "agreementId", "scope", "kind", "value")
       VALUES ($1, $2, 'DEFAULT', 'PERCENT', 30)`,
      [owner.tenantId, agreement.id],
    );

    categoryId = (await get(owner.token, '/expenses/categories').expect(200))
      .body.data[0].id;
    // 100 of operating expense in M2 (an open month: accepted).
    await post(
      owner.token,
      '/expenses',
      {
        categoryId,
        amount: '100.00',
        incurredOn: `${M2}-15`,
        payee: 'Landlord',
        branchId,
      },
      k(),
    ).expect(200);

    reader = await createLimitedActor(
      e2e,
      owner.tenantId,
      [PERMISSION.FINANCE_ANALYTICS_READ],
      'pc-reader',
    );
    // `branches.update_own` makes the caller branch-restricted (RBAC predicate); this one has a branch.
    branchLimited = await createLimitedActor(
      e2e,
      owner.tenantId,
      [PERMISSION.FINANCE_ANALYTICS_READ, PERMISSION.BRANCHES_UPDATE_OWN],
      'pc-branch',
    );
    await e2e.dataSource.getRepository(BranchUser).save({
      tenant: { id: owner.tenantId } as Tenant,
      branch: { id: branchId } as Branch,
      user: { id: branchLimited.userId } as User,
    });
  });

  afterAll(async () => {
    await e2e?.app?.close();
  });

  describe('status and ordering', () => {
    it('lists the tracked months newest first; only the earliest open month can be closed', async () => {
      const res = await get(owner.token, '/finance/periods').expect(200);
      expect(res.body.firstPeriod).toBe(M2);
      expect(res.body.currentPeriod).toBe(M0);
      const by = Object.fromEntries(
        res.body.periods.map((p: any) => [p.period, p]),
      );
      expect(res.body.periods.map((p: any) => p.period)).toEqual([M0, M1, M2]);
      expect(by[M2]).toMatchObject({ status: 'OPEN', canClose: true });
      expect(by[M1]).toMatchObject({
        status: 'OPEN',
        canClose: false,
        closeBlockedBy: 'EARLIER_MONTH_OPEN',
      });
      expect(by[M0]).toMatchObject({
        status: 'CURRENT',
        canClose: false,
        closeBlockedBy: 'MONTH_NOT_ENDED',
      });
    });

    it('refuses the month in progress and a month while an earlier one is open (409 INVALID_STATE)', async () => {
      for (const period of [M0, M1]) {
        const res = await close(owner.token, period).expect(409);
        expect(codeOf(res)).toBe('INVALID_STATE');
      }
      const none = await q(
        `SELECT 1 FROM financial_periods WHERE "tenantId" = $1`,
        [owner.tenantId],
      );
      expect(none).toHaveLength(0);
    });

    it('close and reopen need finance.period.close and an Idempotency-Key; reads need an analytics or close permission', async () => {
      await close(reader.token, M2).expect(403);
      await reopen(reader.token, M2, { reason: 'because' }).expect(403);
      await get(reader.token, '/finance/periods').expect(200);
      const nobody = await createLimitedActor(
        e2e,
        owner.tenantId,
        [PERMISSION.EXPENSES_READ],
        'pc-nobody',
      );
      await get(nobody.token, '/finance/periods').expect(403);
      await post(owner.token, `/finance/periods/${M2}/close`, {}).expect(400); // no key
      await close(owner.token, '2026-13').expect(400);
    });
  });

  describe('closing M2 (US7 AC1, US3 AC3/AC10)', () => {
    let before: any;

    it('two concurrent closes: exactly one wins, the other is a clean 409', async () => {
      before = (await summary(owner.token, M2).expect(200)).body;
      expect(before.metrics.operatingExpenses).toBe(100);
      expect(before.metrics.doctorCompensation).toBe(0);
      expect(before.closedMonths).toEqual([]);

      const results = await Promise.all([
        close(owner.token, M2),
        close(owner.token, M2),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const loser = results.find((r) => r.status === 409)!;
      expect(['ALREADY_CLOSED', 'PERIOD_CLOSING']).toContain(codeOf(loser));
      const winner = results.find((r) => r.status === 200)!;
      expect(winner.body).toMatchObject({
        period: M2,
        status: 'CLOSED',
        version: 1,
        periodic: 1,
        minimumTopUp: 1,
        postedAmount: 4000,
      });

      const rows = await q(
        `SELECT status, version FROM financial_periods WHERE "tenantId" = $1 AND period = $2`,
        [owner.tenantId, M2],
      );
      expect(rows).toEqual([{ status: 'CLOSED', version: 1 }]);
    });

    it('posted the prorated periodic and minimum entries once, dated the last day of the month', async () => {
      const periodic = await entries(owner.tenantId, M2, 'PERIODIC');
      const minimum = await entries(owner.tenantId, M2, 'MINIMUM_TOPUP');
      expect(periodic).toHaveLength(1);
      expect(Number(periodic[0].amount)).toBe(1000);
      expect(periodic[0].earned_on).toBe(lastDayOf(M2));
      expect(minimum).toHaveLength(1);
      expect(Number(minimum[0].amount)).toBe(3000);
    });

    it('wrote the audit transition inside the same transaction', async () => {
      const rows = await q(
        `SELECT from_status, to_status, actor_user_id FROM finance_state_transitions
          WHERE "tenantId" = $1 AND entity_type = 'financial_period'`,
        [owner.tenantId],
      );
      expect(rows).toEqual([
        { from_status: null, to_status: 'CLOSED', actor_user_id: owner.userId },
      ]);
    });

    it('closing it again is 409 ALREADY_CLOSED and adds nothing', async () => {
      const res = await close(owner.token, M2).expect(409);
      expect(codeOf(res)).toBe('ALREADY_CLOSED');
      expect(await entries(owner.tenantId, M2, 'PERIODIC')).toHaveLength(1);
    });

    it('a closed month is served from its snapshot, with the figures it had plus the posted terms (S7.3/S7.5)', async () => {
      const res = await summary(owner.token, M2).expect(200);
      expect(res.body.closedMonths).toEqual([M2]);
      expect(res.body.metrics.operatingExpenses).toBe(
        before.metrics.operatingExpenses,
      );
      expect(res.body.metrics.collectedRevenue).toBe(
        before.metrics.collectedRevenue,
      );
      expect(res.body.metrics.netSales).toBe(before.metrics.netSales);
      // the periodic and minimum entries the close just posted: 1,000 + 3,000
      expect(res.body.metrics.doctorCompensation).toBe(4000);

      const bd = await get(
        owner.token,
        `/analytics/finance/breakdown?from=${M2}-01&to=${lastDayOf(M2)}&dimension=branch`,
      ).expect(200);
      expect(bd.body.total.doctorCompensation).toBe(4000);
    });

    it('a branch-restricted caller is never served the clinic-wide snapshot: the summary stays live and scoped', async () => {
      const res = await summary(branchLimited.token, M2).expect(200);
      expect(res.body.closedMonths).toEqual([]);
      expect(res.body.scope.branchId).toBe('MINE');
    });

    it('GET snapshot returns the stored document; a branch-restricted caller is refused', async () => {
      const res = await get(owner.token, `/finance/periods/${M2}/snapshot`).expect(
        200,
      );
      expect(res.body).toMatchObject({ period: M2, version: 1 });
      expect(res.body.snapshot.schema).toBe(1);
      expect(res.body.snapshot.summary.metrics.operatingExpenses).toBe(100);
      expect(Object.keys(res.body.snapshot.breakdowns).sort()).toEqual([
        'branch',
        'channel',
        'doctor',
        'period',
        'service',
      ]);
      // the snapshot is clinic-wide: a branch-restricted caller is refused, a clinic-wide reader is not
      await get(branchLimited.token, `/finance/periods/${M2}/snapshot`).expect(403);
      await get(reader.token, `/finance/periods/${M2}/snapshot`).expect(200);
      await get(owner.token, `/finance/periods/${M1}/snapshot`).expect(404); // open month
    });
  });

  describe('closed-month immutability (SC-009)', () => {
    it('a user-dated write into the closed month is refused (409 PERIOD_CLOSED)', async () => {
      const res = await post(
        owner.token,
        '/expenses',
        {
          categoryId,
          amount: '10.00',
          incurredOn: `${M2}-20`,
          payee: 'Late',
          branchId,
        },
        k(),
      ).expect(409);
      expect(codeOf(res)).toBe('PERIOD_CLOSED');
    });

    it('a doctor opening balance after the first close is refused (US7 AC2)', async () => {
      await post(
        owner.token,
        '/compensation/opening-balances',
        { staffId, amount: '50.00' },
        k(),
      ).expect(409);
    });
  });

  describe('closing M1, reopening and re-closing (US7 AC3–AC6)', () => {
    it('M1 now closes; its prorated terms are posted for the doctor (agreement still in force)', async () => {
      const res = await close(owner.token, M1).expect(200);
      expect(res.body).toMatchObject({ period: M1, version: 1, periodic: 1 });
      expect(await entries(owner.tenantId, M1, 'PERIODIC')).toHaveLength(1);
      expect(await entries(owner.tenantId, M1, 'MINIMUM_TOPUP')).toHaveLength(1);
      expect(await entries(owner.tenantId, M2, 'PERIODIC')).toHaveLength(1);
    });

    it('only the latest closed month can be reopened, and with a reason', async () => {
      const notLatest = await reopen(owner.token, M2, { reason: 'too early' }).expect(
        409,
      );
      expect(codeOf(notLatest)).toBe('INVALID_STATE');
      await reopen(owner.token, M1, {}).expect(400);
      await reopen(owner.token, M1, { reason: 'ab' }).expect(400);
      const open = await reopen(owner.token, M0, { reason: 'not closed' }).expect(409);
      expect(codeOf(open)).toBe('INVALID_STATE');
    });

    it('reopening M1 frees it: it is no longer served from a snapshot, M2 still is', async () => {
      const res = await reopen(owner.token, M1, {
        reason: 'A refund was recorded against the wrong month',
      }).expect(200);
      expect(res.body).toMatchObject({ period: M1, status: 'REOPENED', version: 2 });

      const m1 = await summary(owner.token, M1).expect(200);
      expect(m1.body.closedMonths).toEqual([]);
      const m2 = await summary(owner.token, M2).expect(200);
      expect(m2.body.closedMonths).toEqual([M2]);

      const list = (await get(owner.token, '/finance/periods').expect(200)).body;
      const row = list.periods.find((p: any) => p.period === M1);
      expect(row).toMatchObject({
        status: 'OPEN',
        canClose: true,
        reopenReason: 'A refund was recorded against the wrong month',
      });

      const trail = await q(
        `SELECT from_status, to_status, reason FROM finance_state_transitions
          WHERE "tenantId" = $1 AND entity_type = 'financial_period' AND to_status = 'REOPENED'`,
        [owner.tenantId],
      );
      expect(trail).toEqual([
        {
          from_status: 'CLOSED',
          to_status: 'REOPENED',
          reason: 'A refund was recorded against the wrong month',
        },
      ]);
    });

    it('closing it again replaces the snapshot, bumps the version and adds no second periodic or minimum entry', async () => {
      const res = await close(owner.token, M1).expect(200);
      expect(res.body).toMatchObject({
        period: M1,
        version: 3,
        periodic: 0,
        minimumTopUp: 0,
        postedAmount: 0,
      });
      expect(await entries(owner.tenantId, M1, 'PERIODIC')).toHaveLength(1);
      expect(await entries(owner.tenantId, M1, 'MINIMUM_TOPUP')).toHaveLength(1);
      const snap = await get(owner.token, `/finance/periods/${M1}/snapshot`).expect(
        200,
      );
      expect(snap.body.version).toBe(3);
    });
  });

  describe('a guarded write racing a running close', () => {
    // A close holds the exclusive lock of its month; a hold of the same lock stands in for it.
    const hold = (ms: number) =>
      e2e.dataSource.transaction(async (m) => {
        await lockPeriodExclusive(m, owner.tenantId, M0);
        await sleep(ms);
      });
    const write = () =>
      post(
        owner.token,
        '/expenses',
        {
          categoryId,
          amount: '5.00',
          incurredOn: `${M0}-01`,
          payee: 'Racing',
          branchId,
        },
        k(),
      );

    it('waits for a short close and then succeeds', async () => {
      const holding = hold(1200);
      await sleep(200);
      const started = Date.now();
      const res = await write();
      await holding;
      expect(res.status).toBe(200);
      expect(Date.now() - started).toBeGreaterThanOrEqual(700);
    });

    it('gets a retryable 409 PERIOD_CLOSING when the close runs longer than 5 s', async () => {
      const holding = hold(6500);
      await sleep(200);
      const res = await write();
      await holding;
      expect(res.status).toBe(409);
      expect(codeOf(res)).toBe('PERIOD_CLOSING');
    }, 30_000);
  });

  describe('tenant isolation', () => {
    it("another clinic sees only its own months and can neither read nor close ours", async () => {
      const list = (await get(foreign.token, '/finance/periods').expect(200)).body;
      expect(list.periods.every((p: any) => p.status !== 'CLOSED')).toBe(true);
      await get(foreign.token, `/finance/periods/${M2}/snapshot`).expect(404);
      const res = await close(foreign.token, M2);
      expect(res.status).toBe(409);
      const rows = await q(
        `SELECT 1 FROM financial_periods WHERE "tenantId" = $1`,
        [foreign.tenantId],
      );
      expect(rows).toHaveLength(0);
    });
  });
});
