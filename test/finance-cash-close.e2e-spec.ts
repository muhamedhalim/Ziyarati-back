/**
 * Spec 018, US4 (tasks T086–T088, T090) — the daily cash close over HTTP against real
 * PostgreSQL (the real `AppModule`, guards, row locks): quickstart S5.1–S5.7, S11 (a cash
 * payment racing a submit), US4 AC6–AC9 and AC10 (self-approval), role and branch scope,
 * idempotency and `KEY_REUSED`, validation, and tenant isolation.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { createLimitedActor } from './utils/limited-actor';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { PERMISSION, ROLE } from '../src/rbac/rbac.constants';
import {
  ensureCashBox,
  ensureDefaultBank,
  type TreasuryAccountRef,
} from '../src/modules/treasury/treasury-accounts';
import {
  addDays,
  recordTreasuryMovement,
} from '../src/modules/treasury/treasury-movements';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);
const YESTERDAY = addDays(TODAY, -1);
const TOMORROW = addDays(TODAY, 1);
const localToday = (timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());

describe('Daily cash close — HTTP e2e (spec 018 T086–T090)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchA: string;
  let branchB: string;
  let receptionist: { userId: string; token: string };
  let branchManager: { userId: string; token: string };
  let viewer: { userId: string; token: string };
  let approver2: { userId: string; token: string };
  let doctor: { userId: string; token: string };
  let seq = 0;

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
  const codeOf = (res: request.Response) =>
    res.body.code ?? res.body.error?.code;

  const signFor = (userId: string, tenantId: string) =>
    e2e.jwt.signAsync(
      { sub: userId, tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>('JWT_ACCESS_SECRET', 'dev-access-secret'),
        expiresIn: '15m',
      },
    );

  const makeBranch = (tenantId: string, name: string, timezone = 'UTC') =>
    e2e.dataSource
      .getRepository(Branch)
      .save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: tenantId } as Tenant,
          name,
          timezone,
          is_active: true,
        }),
      )
      .then((b) => b.id);

  const makeStaffUser = async (tenantId: string, slug: string, label: string) => {
    const ds = e2e.dataSource;
    const suffix = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: tenantId } as Tenant,
        email: `${suffix}@example.test`,
        full_name: `T ${suffix}`,
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, user.id, slug);
    return { userId: user.id, token: await signFor(user.id, tenantId) };
  };

  const assignBranch = (tenantId: string, branchId: string, userId: string) =>
    e2e.dataSource.getRepository(BranchUser).save({
      tenant: { id: tenantId } as Tenant,
      branch: { id: branchId } as Branch,
      user: { id: userId } as User,
    });

  /** Treasury tracking starts before every date used here (a fresh clinic starts "now"). */
  const trackFromTheStart = async (tenantId: string, token: string) => {
    await get(token, '/finance/settings').expect(200);
    await q(
      `UPDATE tenant_finance_settings SET treasury_tracking_started_at = '2020-01-01T00:00:00Z' WHERE "tenantId" = $1`,
      [tenantId],
    );
  };

  const boxOf = (tenantId: string, branchId: string): Promise<TreasuryAccountRef> =>
    e2e.dataSource.transaction((m) => ensureCashBox(m, tenantId, branchId, 'SAR'));

  /** A cash movement in a box: automatic (no `businessDate`) or user-dated. */
  const move = (
    account: TreasuryAccountRef,
    direction: 'IN' | 'OUT',
    cents: number,
    over: { businessDate?: string; occurredAt?: Date; category?: any; sourceType?: any } = {},
  ) =>
    e2e.dataSource.transaction((m) =>
      recordTreasuryMovement(m, {
        account,
        direction,
        amountCents: cents,
        currency: 'SAR',
        category:
          over.category ?? (direction === 'IN' ? 'PATIENT_COLLECTION' : 'EXPENSE_PAYMENT'),
        sourceType: over.sourceType ?? 'payment',
        sourceId: null,
        sourceKey: `cc-e2e:${account.id}:${++seq}:${randomUUID()}`,
        paymentMethod: 'cash',
        businessDate: over.businessDate,
        occurredAt: over.occurredAt,
      }),
    );

  /** Opening 500, cash in 1,200, cash out 300 on `date` (quickstart S5.1: expected 1,400). */
  const seedS51 = async (account: TreasuryAccountRef, date: string) => {
    await move(account, 'IN', 50_000, {
      businessDate: addDays(date, -1),
      category: 'OPENING_BALANCE',
      sourceType: 'opening',
    });
    await move(account, 'IN', 70_000, { businessDate: date });
    await move(account, 'IN', 50_000, { businessDate: date });
    await move(account, 'OUT', 30_000, { businessDate: date });
  };

  const preview = (tok: string, accountId: string, businessDate: string) =>
    get(tok, `/treasury/cash-closings/preview?accountId=${accountId}&businessDate=${businessDate}`);
  const submit = (
    tok: string,
    body: Record<string, unknown>,
    key = k(),
  ) => post(tok, '/treasury/cash-closings', body, key);
  const approve = (tok: string, id: string, body: object = {}, key = k()) =>
    post(tok, `/treasury/cash-closings/${id}/approve`, body, key);
  const reject = (tok: string, id: string, body: object = {}, key = k()) =>
    post(tok, `/treasury/cash-closings/${id}/reject`, body, key);

  const balanceThrough = async (accountId: string, date: string) => {
    const [row] = await q(
      `SELECT COALESCE(SUM(CASE direction WHEN 'IN' THEN amount ELSE -amount END), 0)::numeric AS bal
         FROM treasury_movements WHERE "accountId" = $1 AND business_date <= $2::date`,
      [accountId, date],
    );
    return Number(row.bal);
  };
  const countOf = async (sql: string, params: unknown[]) =>
    Number((await q(sql, params))[0].n);

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'cc-owner');
    foreign = await createOwnerFixture(e2e, 'cc-foreign');
    await trackFromTheStart(owner.tenantId, owner.token);
    await trackFromTheStart(foreign.tenantId, foreign.token);
    branchA = await makeBranch(owner.tenantId, 'Cash Close Branch A');
    branchB = await makeBranch(owner.tenantId, 'Cash Close Branch B');

    receptionist = await makeStaffUser(owner.tenantId, ROLE.RECEPTIONIST, 'recept');
    await assignBranch(owner.tenantId, branchA, receptionist.userId);
    doctor = await makeStaffUser(owner.tenantId, ROLE.DOCTOR, 'doctor');

    branchManager = await createLimitedActor(
      e2e,
      owner.tenantId,
      [PERMISSION.CASH_CLOSE_SUBMIT, PERMISSION.TREASURY_READ, PERMISSION.BRANCHES_UPDATE_OWN],
      'cc-bm',
    );
    await assignBranch(owner.tenantId, branchA, branchManager.userId);
    viewer = await createLimitedActor(
      e2e,
      owner.tenantId,
      [PERMISSION.TREASURY_READ, PERMISSION.BRANCHES_UPDATE_OWN],
      'cc-viewer',
    );
    await assignBranch(owner.tenantId, branchA, viewer.userId);
    // a second holder of treasury.adjust.approve: the owner can no longer approve their own submission (OD-16)
    approver2 = await createLimitedActor(
      e2e,
      owner.tenantId,
      [PERMISSION.TREASURY_ADJUST_APPROVE, PERMISSION.TREASURY_READ],
      'cc-approver2',
    );
  }, 180_000);

  afterAll(async () => {
    // Tenants holding financial rows keep append-only history: left behind, ids are random.
    await e2e.app.close();
  }, 60_000);

  describe('who may do what', () => {
    it('401 without a token; 403 for a doctor and for a viewer who cannot submit', async () => {
      const box = await boxOf(owner.tenantId, branchA);
      await http().get(`${API}/treasury/cash-closings`).expect(401);
      await get(doctor.token, '/treasury/cash-closings').expect(403);
      await preview(doctor.token, box.id, YESTERDAY).expect(403);
      await submit(doctor.token, { accountId: box.id, businessDate: YESTERDAY, countedAmount: '0' }).expect(403);
      await submit(viewer.token, { accountId: box.id, businessDate: YESTERDAY, countedAmount: '0' }).expect(403);
    });

    it('approving or rejecting needs treasury.adjust.approve: a receptionist and a branch manager get 403', async () => {
      const id = randomUUID();
      await approve(receptionist.token, id).expect(403);
      await approve(branchManager.token, id).expect(403);
      await reject(receptionist.token, id, { reason: 'no way' }).expect(403);
    });

    it('a write needs the Idempotency-Key header (400 without it)', async () => {
      const box = await boxOf(owner.tenantId, branchA);
      await post(owner.token, '/treasury/cash-closings', {
        accountId: box.id,
        businessDate: YESTERDAY,
        countedAmount: '0',
      }).expect(400);
    });
  });

  describe('validation', () => {
    it('unknown fields, negative / 3-decimal counts and a bad date are 400; a future day and a non-cash-box are refused', async () => {
      const box = await boxOf(owner.tenantId, branchA);
      const bank = await e2e.dataSource.transaction((m) =>
        ensureDefaultBank(m, owner.tenantId, 'SAR'),
      );
      const base = { accountId: box.id, businessDate: YESTERDAY, countedAmount: '10.00' };
      await submit(owner.token, { ...base, status: 'APPROVED' }).expect(400);
      await submit(owner.token, { ...base, difference: '0' }).expect(400);
      await submit(owner.token, { ...base, countedAmount: '-1.00' }).expect(400);
      await submit(owner.token, { ...base, countedAmount: '10.005' }).expect(400);
      await submit(owner.token, { ...base, businessDate: '2026-13-45' }).expect(400);
      // a day that has not begun yet in the branch's own timezone
      await submit(owner.token, { ...base, businessDate: TOMORROW }).expect(400);
      await preview(owner.token, box.id, TOMORROW).expect(400);
      // a bank account is not a cash box
      await submit(owner.token, { ...base, accountId: bank.id }).expect(404);
      await preview(owner.token, bank.id, YESTERDAY).expect(404);
      // nothing was stored by any of the above
      expect(
        await countOf(`SELECT count(*)::int AS n FROM cash_closing_submissions WHERE "tenantId" = $1`, [owner.tenantId]),
      ).toBe(0);
    });
  });

  describe('S5.1–S5.3: preview, count, submit, approve (box A, yesterday)', () => {
    let box: TreasuryAccountRef;
    let closingId: string;
    let adjustmentId: string;
    let submissionId: string;
    const KEY = k();

    beforeAll(async () => {
      box = await boxOf(owner.tenantId, branchA);
      await seedS51(box, YESTERDAY);
      // card money lands in the bank, never the cash box (S5.1: card 400 excluded)
      const bank = await e2e.dataSource.transaction((m) => ensureDefaultBank(m, owner.tenantId, 'SAR'));
      await move(bank, 'IN', 40_000, { businessDate: YESTERDAY });
    });

    it('S5.1: the server computes opening 500, cash in 1,200, cash out 300, expected 1,400; the first preview by a submitter creates the OPEN record', async () => {
      const res = await preview(receptionist.token, box.id, YESTERDAY).expect(200);
      expect(res.body).toMatchObject({
        accountId: box.id,
        businessDate: YESTERDAY,
        opening: 500,
        cashIn: 1200,
        cashOut: 300,
        expected: 1400,
        status: 'OPEN',
        submittable: true,
        currency: 'SAR',
      });
      const rows = await q(
        `SELECT status FROM cash_closings WHERE "accountId" = $1 AND business_date = $2::date`,
        [box.id, YESTERDAY],
      );
      expect(rows).toEqual([{ status: 'OPEN' }]);
      closingId = res.body.closingId;
      // a second preview does not duplicate it
      await preview(receptionist.token, box.id, YESTERDAY).expect(200);
      expect(await countOf(`SELECT count(*)::int AS n FROM cash_closings WHERE "accountId" = $1`, [box.id])).toBe(1);
    });

    it('a read-only viewer previews but creates no record', async () => {
      const res = await preview(viewer.token, box.id, addDays(YESTERDAY, -3)).expect(200);
      expect(res.body.submittable).toBe(false);
      expect(res.body.closingId).toBeNull();
      expect(
        await countOf(
          `SELECT count(*)::int AS n FROM cash_closings WHERE "accountId" = $1 AND business_date = $2::date`,
          [box.id, addDays(YESTERDAY, -3)],
        ),
      ).toBe(0);
    });

    it('S5.2: counting 1,380 without a reason is 422 REASON_REQUIRED and stores nothing', async () => {
      const res = await submit(receptionist.token, {
        accountId: box.id,
        businessDate: YESTERDAY,
        countedAmount: '1380.00',
      }).expect(422);
      expect(codeOf(res)).toBe('REASON_REQUIRED');
      expect(await countOf(`SELECT count(*)::int AS n FROM cash_closing_submissions WHERE "cashClosingId" = $1`, [closingId])).toBe(0);
      expect(await countOf(`SELECT count(*)::int AS n FROM treasury_adjustments WHERE "accountId" = $1`, [box.id])).toBe(0);
      // a one-letter "reason" is not a reason
      await submit(receptionist.token, {
        accountId: box.id,
        businessDate: YESTERDAY,
        countedAmount: '1380.00',
        reason: 'x',
      }).expect(422);
    });

    it('S5.2: with a reason it is SUBMITTED with a PROPOSED -20 adjustment; the official balance does not move', async () => {
      const res = await submit(
        receptionist.token,
        { accountId: box.id, businessDate: YESTERDAY, countedAmount: '1380.00', reason: 'Two coins missing from the drawer' },
        KEY,
      ).expect(200);
      expect(res.body).toMatchObject({
        id: closingId,
        status: 'SUBMITTED',
        replay: false,
        autoApproved: false,
        latestSubmission: {
          openingAmount: 500,
          cashIn: 1200,
          cashOut: 300,
          expectedAmount: 1400,
          countedAmount: 1380,
          difference: -20,
          reason: 'Two coins missing from the drawer',
        },
      });
      submissionId = res.body.latestSubmission.id;
      adjustmentId = res.body.latestSubmission.adjustmentId;
      const [adj] = await q(
        `SELECT status, source, amount, "cashClosingId", proposed_by_user_id, "movementId" FROM treasury_adjustments WHERE id = $1`,
        [adjustmentId],
      );
      expect(adj).toMatchObject({ status: 'PROPOSED', source: 'CASH_CLOSE', cashClosingId: closingId, proposed_by_user_id: receptionist.userId, movementId: null });
      expect(Number(adj.amount)).toBe(-20);
      // official balance unchanged until approval
      expect(await balanceThrough(box.id, TODAY)).toBe(1400);
      // the in-transaction trail: OPEN -> SUBMITTED, with the amounts
      const trail = await q(
        `SELECT from_status, to_status, actor_user_id FROM finance_state_transitions
          WHERE "tenantId" = $1 AND entity_type = 'cash_closing' AND entity_id = $2 ORDER BY created_at`,
        [owner.tenantId, closingId],
      );
      expect(trail).toEqual([{ from_status: 'OPEN', to_status: 'SUBMITTED', actor_user_id: receptionist.userId }]);
    });

    it('a replay with the same key returns the same submission and creates nothing; the same key with another count is 409 KEY_REUSED', async () => {
      const replay = await submit(
        receptionist.token,
        { accountId: box.id, businessDate: YESTERDAY, countedAmount: '1380.00', reason: 'Two coins missing from the drawer' },
        KEY,
      ).expect(200);
      expect(replay.body.replay).toBe(true);
      expect(replay.body.latestSubmission.id).toBe(submissionId);
      const reused = await submit(
        receptionist.token,
        { accountId: box.id, businessDate: YESTERDAY, countedAmount: '1390.00', reason: 'Two coins missing from the drawer' },
        KEY,
      ).expect(409);
      expect(codeOf(reused)).toBe('KEY_REUSED');
      expect(await countOf(`SELECT count(*)::int AS n FROM cash_closing_submissions WHERE "cashClosingId" = $1`, [closingId])).toBe(1);
      expect(await countOf(`SELECT count(*)::int AS n FROM treasury_adjustments WHERE "accountId" = $1`, [box.id])).toBe(1);
    });

    it('a second submit while one is waiting for a decision is 409 INVALID_STATE', async () => {
      const res = await submit(receptionist.token, {
        accountId: box.id,
        businessDate: YESTERDAY,
        countedAmount: '1400.00',
      }).expect(409);
      expect(codeOf(res)).toBe('INVALID_STATE');
    });

    it('the difference cannot be approved through the generic adjustments route (it is decided through its close)', async () => {
      const res = await post(owner.token, `/treasury/adjustments/${adjustmentId}/approve`, {}, k()).expect(409);
      expect(codeOf(res)).toBe('INVALID_STATE');
      const rej = await post(owner.token, `/treasury/adjustments/${adjustmentId}/reject`, { reason: 'trying the side door' }, k()).expect(409);
      expect(codeOf(rej)).toBe('INVALID_STATE');
    });

    it('S5.4 / US4 AC9: a user-dated cash movement on the submitted day is refused (409 CASH_DAY_CLOSED); an automatic cash event of that day lands on the next date with its original date', async () => {
      const bank = await e2e.dataSource.transaction((m) => ensureDefaultBank(m, owner.tenantId, 'SAR'));
      const refused = await post(
        owner.token,
        '/treasury/transfers',
        { fromAccountId: box.id, toAccountId: bank.id, amount: '10.00', occurredOn: YESTERDAY },
        k(),
      ).expect(409);
      expect(codeOf(refused)).toBe('CASH_DAY_CLOSED');
      const refund = await move(box, 'OUT', 2_500, {
        occurredAt: new Date(`${YESTERDAY}T12:00:00Z`),
        category: 'PATIENT_REFUND',
        sourceType: 'refund',
      });
      expect(refund).toMatchObject({ businessDate: TODAY, originalBusinessDate: YESTERDAY });
      // the pending close's expected amount is frozen: yesterday's balance still equals the submission
      expect(await balanceThrough(box.id, YESTERDAY)).toBe(1400);
    });

    it('S5.3: the Owner approves: ONE -20 movement on the closed day, APPROVED; the balance at the end of that day equals the count', async () => {
      const res = await approve(owner.token, closingId, {}).expect(200);
      expect(res.body).toMatchObject({ id: closingId, status: 'APPROVED', replay: false, selfApproved: false, autoApproved: false, decidedByUserId: owner.userId });
      const movements = await q(
        `SELECT direction, amount, category, business_date, original_business_date FROM treasury_movements
          WHERE "accountId" = $1 AND category = 'CASH_CLOSE_DIFFERENCE'`,
        [box.id],
      );
      expect(movements).toHaveLength(1);
      expect(movements[0]).toMatchObject({ direction: 'OUT', category: 'CASH_CLOSE_DIFFERENCE' });
      expect(Number(movements[0].amount)).toBe(20);
      expect(String(movements[0].business_date)).toContain(YESTERDAY.slice(0, 4));
      expect(movements[0].original_business_date).toBeNull();
      expect(await balanceThrough(box.id, YESTERDAY)).toBe(1380);
      const [adj] = await q(`SELECT status, "movementId", decided_by_user_id FROM treasury_adjustments WHERE id = $1`, [adjustmentId]);
      expect(adj).toMatchObject({ status: 'APPROVED', decided_by_user_id: owner.userId });
      expect(adj.movementId).toBeTruthy();
      const trail = await q(
        `SELECT to_status, self_approval FROM finance_state_transitions
          WHERE "tenantId" = $1 AND entity_type = 'cash_closing' AND entity_id = $2 ORDER BY created_at`,
        [owner.tenantId, closingId],
      );
      expect(trail.map((t: any) => t.to_status)).toEqual(['SUBMITTED', 'APPROVED']);
    });

    it('approving again is a no-op replay (still ONE movement)', async () => {
      const again = await approve(owner.token, closingId, {}).expect(200);
      expect(again.body.replay).toBe(true);
      expect(await countOf(`SELECT count(*)::int AS n FROM treasury_movements WHERE "accountId" = $1 AND category = 'CASH_CLOSE_DIFFERENCE'`, [box.id])).toBe(1);
    });

    it('US4 AC8: an APPROVED close cannot be submitted again or edited (409 ALREADY_CLOSED), whatever the key; rejecting it is refused too', async () => {
      const res = await submit(receptionist.token, {
        accountId: box.id,
        businessDate: YESTERDAY,
        countedAmount: '1380.00',
      }).expect(409);
      expect(codeOf(res)).toBe('ALREADY_CLOSED');
      const rej = await reject(owner.token, closingId, { reason: 'changed my mind' }).expect(409);
      expect(codeOf(rej)).toBe('INVALID_STATE');
    });

    it('an earlier day can no longer be closed once a later one is (409 CASH_DAY_CLOSED), and the day itself still lists as APPROVED', async () => {
      const res = await submit(receptionist.token, {
        accountId: box.id,
        businessDate: addDays(YESTERDAY, -2),
        countedAmount: '0',
      }).expect(409);
      expect(codeOf(res)).toBe('CASH_DAY_CLOSED');
      const list = await get(owner.token, '/treasury/cash-closings?status=APPROVED').expect(200);
      const mine = list.body.data.find((c: any) => c.id === closingId);
      expect(mine).toMatchObject({ status: 'APPROVED', businessDate: YESTERDAY, accountName: box.name });
      expect(mine.latestSubmission.difference).toBe(-20);
    });
  });

  describe('rejection and recount (US4 AC7, box B)', () => {
    let box: TreasuryAccountRef;
    let closingId: string;
    let firstAdjustment: string;

    beforeAll(async () => {
      box = await boxOf(owner.tenantId, branchB);
      await seedS51(box, YESTERDAY);
    });

    it('a count 50 over the expected is SUBMITTED with a +50 proposal', async () => {
      const res = await submit(owner.token, {
        accountId: box.id,
        businessDate: YESTERDAY,
        countedAmount: '1450.00',
        reason: 'A patient paid twice by mistake',
      }).expect(200);
      expect(res.body.status).toBe('SUBMITTED');
      expect(res.body.latestSubmission.difference).toBe(50);
      closingId = res.body.id;
      firstAdjustment = res.body.latestSubmission.adjustmentId;
    });

    it('a rejection needs a reason (422), then posts nothing, keeps the reason and rejects the adjustment', async () => {
      const bad = await reject(owner.token, closingId, {}).expect(422);
      expect(codeOf(bad)).toBe('REASON_REQUIRED');
      const res = await reject(owner.token, closingId, { reason: 'Recount with a second person' }).expect(200);
      expect(res.body).toMatchObject({ status: 'REJECTED', decisionReason: 'Recount with a second person', replay: false });
      expect(await countOf(`SELECT count(*)::int AS n FROM treasury_movements WHERE "accountId" = $1 AND category = 'CASH_CLOSE_DIFFERENCE'`, [box.id])).toBe(0);
      const [adj] = await q(`SELECT status, decision_reason FROM treasury_adjustments WHERE id = $1`, [firstAdjustment]);
      expect(adj).toMatchObject({ status: 'REJECTED', decision_reason: 'Recount with a second person' });
      expect(await balanceThrough(box.id, TODAY)).toBe(1400);
      const again = await reject(owner.token, closingId, { reason: 'Recount with a second person' }).expect(200);
      expect(again.body.replay).toBe(true);
    });

    it('a rejected day does not block cash movements again, and can be recounted by anyone allowed to submit for that branch; every submission is kept', async () => {
      // the rejected close no longer counts as "closed": a user-dated movement on that day is accepted
      const mv = await move(box, 'IN', 1_000, { businessDate: YESTERDAY });
      expect(mv).toMatchObject({ businessDate: YESTERDAY, originalBusinessDate: null });
      const recount = await submit(owner.token, {
        accountId: box.id,
        businessDate: YESTERDAY,
        countedAmount: '1410.00',
        reason: 'Recounted: 10 over once the late payment is included',
      }).expect(200);
      // expected is recomputed (1,400 + the 10 just added), so the recount matches
      expect(recount.body.latestSubmission.expectedAmount).toBe(1410);
      expect(recount.body.latestSubmission.difference).toBe(0);
      expect(recount.body.status).toBe('APPROVED');
      expect(recount.body.autoApproved).toBe(true);
      expect(await countOf(`SELECT count(*)::int AS n FROM cash_closing_submissions WHERE "cashClosingId" = $1`, [closingId])).toBe(2);
      const trail = await q(
        `SELECT to_status FROM finance_state_transitions WHERE "tenantId" = $1 AND entity_type = 'cash_closing' AND entity_id = $2 ORDER BY created_at`,
        [owner.tenantId, closingId],
      );
      expect(trail.map((t: any) => t.to_status)).toEqual(['SUBMITTED', 'REJECTED', 'SUBMITTED', 'APPROVED']);
    });
  });

  describe('OD-5: a zero difference needs no approver', () => {
    it('S5.5: counting exactly the expected amount is APPROVED by the system at once, with no adjustment and no movement', async () => {
      const branch = await makeBranch(owner.tenantId, 'Cash Close Zero');
      const box = await boxOf(owner.tenantId, branch);
      await seedS51(box, YESTERDAY);
      const res = await submit(owner.token, { accountId: box.id, businessDate: YESTERDAY, countedAmount: '1400.00' }).expect(200);
      expect(res.body).toMatchObject({ status: 'APPROVED', autoApproved: true, decidedByUserId: null });
      expect(res.body.latestSubmission).toMatchObject({ difference: 0, adjustmentId: null });
      expect(await countOf(`SELECT count(*)::int AS n FROM treasury_adjustments WHERE "accountId" = $1`, [box.id])).toBe(0);
      expect(await countOf(`SELECT count(*)::int AS n FROM treasury_movements WHERE "accountId" = $1 AND category = 'CASH_CLOSE_DIFFERENCE'`, [box.id])).toBe(0);
      const trail = await q(
        `SELECT to_status, actor_user_id FROM finance_state_transitions WHERE "tenantId" = $1 AND entity_type = 'cash_closing' AND entity_id = $2 ORDER BY created_at`,
        [owner.tenantId, res.body.id],
      );
      expect(trail.map((t: any) => t.to_status)).toEqual(['SUBMITTED', 'APPROVED']);
      expect(trail[1].actor_user_id).toBeNull();
      // final: a second close of that day is refused
      const again = await submit(owner.token, { accountId: box.id, businessDate: YESTERDAY, countedAmount: '1400.00' }).expect(409);
      expect(codeOf(again)).toBe('ALREADY_CLOSED');
    });

    it('a counted amount of 0 against an empty box is a valid zero-difference close', async () => {
      const branch = await makeBranch(owner.tenantId, 'Cash Close Empty');
      const box = await boxOf(owner.tenantId, branch);
      const res = await submit(owner.token, { accountId: box.id, businessDate: YESTERDAY, countedAmount: '0' }).expect(200);
      expect(res.body.status).toBe('APPROVED');
      expect(res.body.latestSubmission.expectedAmount).toBe(0);
    });
  });

  describe('S5.6: the business date is the branch\'s own local day', () => {
    it('a day that has begun in Kiritimati (UTC+14) cannot be closed for a box in Pago Pago (UTC-11) — the same date is the future there', async () => {
      const kiri = await makeBranch(owner.tenantId, 'Cash Close Kiritimati', 'Pacific/Kiritimati');
      const pago = await makeBranch(owner.tenantId, 'Cash Close Pago Pago', 'Pacific/Pago_Pago');
      const kiriBox = await boxOf(owner.tenantId, kiri);
      const pagoBox = await boxOf(owner.tenantId, pago);
      const kiriToday = localToday('Pacific/Kiritimati');
      expect(kiriToday > localToday('Pacific/Pago_Pago')).toBe(true);
      await preview(owner.token, kiriBox.id, kiriToday).expect(200);
      await preview(owner.token, pagoBox.id, kiriToday).expect(400);
      const ok = await submit(owner.token, { accountId: kiriBox.id, businessDate: kiriToday, countedAmount: '0' }).expect(200);
      expect(ok.body.businessDate).toBe(kiriToday);
      // an automatic event now lands on the branch's NEXT local day, not on the UTC date
      const shifted = await move(kiriBox, 'IN', 100);
      expect(shifted).toMatchObject({ businessDate: addDays(kiriToday, 1), originalBusinessDate: kiriToday });
      const res = await preview(owner.token, kiriBox.id, kiriToday).expect(200);
      expect(res.body.timezone).toBe('Pacific/Kiritimati');
    });
  });

  describe('branch scope and tenant isolation', () => {
    it('a receptionist sees and closes only their own branch\'s cash box; another branch is 404, never 403', async () => {
      const boxA = await boxOf(owner.tenantId, branchA);
      const boxB = await boxOf(owner.tenantId, branchB);
      await preview(receptionist.token, boxA.id, YESTERDAY).expect(200);
      await preview(receptionist.token, boxB.id, YESTERDAY).expect(404);
      await submit(receptionist.token, { accountId: boxB.id, businessDate: addDays(YESTERDAY, -7), countedAmount: '0' }).expect(404);
      const accounts = await get(receptionist.token, '/treasury/accounts').expect(200);
      const ids = accounts.body.data.map((a: any) => a.id);
      expect(ids).toContain(boxA.id);
      expect(ids).not.toContain(boxB.id);
      expect(accounts.body.data.every((a: any) => a.kind === 'CASH_BOX')).toBe(true);
      const list = await get(receptionist.token, '/treasury/cash-closings?from=2020-01-01').expect(200);
      expect(list.body.data.every((c: any) => c.branchId === branchA)).toBe(true);
      expect(list.body.data.length).toBeGreaterThan(0);
      // asking for another branch explicitly is a 403 (it is the caller's own filter, not a record)
      await get(receptionist.token, `/treasury/cash-closings?branchId=${branchB}`).expect(403);
    });

    it('a branch manager is confined to their branch too; the Owner sees every branch', async () => {
      const boxB = await boxOf(owner.tenantId, branchB);
      await preview(branchManager.token, boxB.id, YESTERDAY).expect(404);
      const all = await get(owner.token, '/treasury/cash-closings?from=2020-01-01&limit=100').expect(200);
      const branches = new Set(all.body.data.map((c: any) => c.branchId));
      expect(branches.has(branchA) && branches.has(branchB)).toBe(true);
    });

    it('a receptionist cannot decide a close of their own branch, and another clinic\'s close is 404 for everyone', async () => {
      const boxA = await boxOf(owner.tenantId, branchA);
      const [closing] = await q(`SELECT id FROM cash_closings WHERE "accountId" = $1 LIMIT 1`, [boxA.id]);
      await approve(receptionist.token, closing.id).expect(403);
      await approve(foreign.token, closing.id).expect(404);
      await reject(foreign.token, closing.id, { reason: 'not yours to reject' }).expect(404);
      const foreignBranch = await makeBranch(foreign.tenantId, 'Foreign Branch');
      const foreignBox = await boxOf(foreign.tenantId, foreignBranch);
      await preview(owner.token, foreignBox.id, YESTERDAY).expect(404);
      await submit(owner.token, { accountId: foreignBox.id, businessDate: YESTERDAY, countedAmount: '0' }).expect(404);
      const foreignList = await get(foreign.token, '/treasury/cash-closings?from=2020-01-01').expect(200);
      expect(foreignList.body.data).toEqual([]);
    });
  });

  describe('US4 AC10 / FR-066: approving one\'s own submission', () => {
    it('with another approver in the clinic the submitter cannot approve their own close (403 SELF_APPROVAL_NOT_ALLOWED); the other approver can', async () => {
      const branch = await makeBranch(owner.tenantId, 'Cash Close Self');
      const box = await boxOf(owner.tenantId, branch);
      await seedS51(box, YESTERDAY);
      const sub = await submit(owner.token, {
        accountId: box.id,
        businessDate: YESTERDAY,
        countedAmount: '1300.00',
        reason: 'Petty cash taken without a receipt',
      }).expect(200);
      const denied = await approve(owner.token, sub.body.id).expect(403);
      expect(codeOf(denied)).toBe('SELF_APPROVAL_NOT_ALLOWED');
      expect(await countOf(`SELECT count(*)::int AS n FROM treasury_movements WHERE "accountId" = $1 AND category = 'CASH_CLOSE_DIFFERENCE'`, [box.id])).toBe(0);
      const [still] = await q(`SELECT status FROM cash_closings WHERE id = $1`, [sub.body.id]);
      expect(still.status).toBe('SUBMITTED');
      const ok = await approve(approver2.token, sub.body.id).expect(200);
      expect(ok.body).toMatchObject({ status: 'APPROVED', selfApproved: false });
      // rejecting one's own is never a self-approval: no check
      const branch2 = await makeBranch(owner.tenantId, 'Cash Close Self 2');
      const box2 = await boxOf(owner.tenantId, branch2);
      await seedS51(box2, YESTERDAY);
      const sub2 = await submit(owner.token, { accountId: box2.id, businessDate: YESTERDAY, countedAmount: '1500.00', reason: 'Found cash in the safe' }).expect(200);
      await reject(owner.token, sub2.body.id, { reason: 'Counting again' }).expect(200);
    });

    it('when the submitter is the ONLY holder of treasury.adjust.approve the approval is allowed and flagged self-approved', async () => {
      const solo = await createOwnerFixture(e2e, 'cc-solo');
      await trackFromTheStart(solo.tenantId, solo.token);
      const branch = await makeBranch(solo.tenantId, 'Solo Branch');
      const box = await boxOf(solo.tenantId, branch);
      await seedS51(box, YESTERDAY);
      const sub = await submit(solo.token, {
        accountId: box.id,
        businessDate: YESTERDAY,
        countedAmount: '1390.00',
        reason: 'Owner counted alone',
      }).expect(200);
      const ok = await approve(solo.token, sub.body.id).expect(200);
      expect(ok.body).toMatchObject({ status: 'APPROVED', selfApproved: true });
      const [t] = await q(
        `SELECT self_approval FROM finance_state_transitions
          WHERE "tenantId" = $1 AND entity_type = 'cash_closing' AND entity_id = $2 AND to_status = 'APPROVED'`,
        [solo.tenantId, sub.body.id],
      );
      expect(t.self_approval).toBe(true);
      const [adjT] = await q(
        `SELECT self_approval FROM finance_state_transitions
          WHERE "tenantId" = $1 AND entity_type = 'treasury_adjustment' AND to_status = 'APPROVED'`,
        [solo.tenantId],
      );
      expect(adjT.self_approval).toBe(true);
    });
  });

  describe('closed financial months (SC-009)', () => {
    it('a day in a closed month cannot be closed (409 PERIOD_CLOSED)', async () => {
      const t = await createOwnerFixture(e2e, 'cc-period');
      await trackFromTheStart(t.tenantId, t.token);
      const branch = await makeBranch(t.tenantId, 'Period Branch');
      const box = await boxOf(t.tenantId, branch);
      await q(
        `INSERT INTO financial_periods ("tenantId", period, status, closed_at, snapshot)
         VALUES ($1, '2020-01', 'CLOSED', now(), '{}'::jsonb)`,
        [t.tenantId],
      );
      const res = await submit(t.token, { accountId: box.id, businessDate: '2020-01-15', countedAmount: '0' }).expect(409);
      expect(codeOf(res)).toBe('PERIOD_CLOSED');
    });
  });

  describe('FR-039a: days with cash but no close', () => {
    it('the list names the business dates that moved cash and were never closed (newest first), and drops them once closed', async () => {
      const t = await createOwnerFixture(e2e, 'cc-unclosed');
      await trackFromTheStart(t.tenantId, t.token);
      const branch = await makeBranch(t.tenantId, 'Unclosed Branch');
      const box = await boxOf(t.tenantId, branch);
      const d1 = addDays(YESTERDAY, -2);
      await move(box, 'IN', 1_000, { businessDate: d1 });
      await move(box, 'IN', 2_000, { businessDate: d1 });
      await move(box, 'OUT', 500, { businessDate: YESTERDAY });
      const before = await get(t.token, '/treasury/cash-closings?from=2020-01-01').expect(200);
      expect(before.body.unclosedDays).toEqual([
        { accountId: box.id, accountName: box.name, branchId: branch, businessDate: YESTERDAY, movements: 1 },
        { accountId: box.id, accountName: box.name, branchId: branch, businessDate: d1, movements: 2 },
      ]);
      await submit(t.token, { accountId: box.id, businessDate: d1, countedAmount: '30.00' }).expect(200);
      const after = await get(t.token, '/treasury/cash-closings?from=2020-01-01').expect(200);
      expect(after.body.unclosedDays.map((d: any) => d.businessDate)).toEqual([YESTERDAY]);
    });
  });

  describe('S11 / T090: concurrency', () => {
    const freshBox = async (label: string) => {
      const branch = await makeBranch(owner.tenantId, `Cash Close ${label}`);
      const box = await boxOf(owner.tenantId, branch);
      await move(box, 'IN', 10_000, { businessDate: YESTERDAY });
      return box;
    };

    it('two cash payments racing a submit: each is either in the expected amount or on the next date — never both, never neither', async () => {
      for (let round = 0; round < 4; round++) {
        const box = await freshBox(`race-${round}`);
        const [res, p1, p2] = await Promise.all([
          submit(owner.token, {
            accountId: box.id,
            businessDate: TODAY,
            countedAmount: '5000.00',
            reason: 'Counted during the rush',
          }),
          move(box, 'IN', 1_000),
          move(box, 'IN', 2_000),
        ]);
        expect(res.status).toBe(200);
        const expected = res.body.latestSubmission.expectedAmount as number;
        // the ledger through the closed day equals what the close saw: nothing slipped in afterwards
        expect(await balanceThrough(box.id, TODAY)).toBe(expected);
        for (const p of [p1!, p2!]) {
          const included = p.businessDate === TODAY && p.originalBusinessDate === null;
          const shifted = p.businessDate === TOMORROW && p.originalBusinessDate === TODAY;
          expect(included || shifted).toBe(true);
          expect(included && shifted).toBe(false);
        }
        // the cash in of the submission is exactly the payments that landed on the day
        const [{ s }] = await q(
          `SELECT COALESCE(SUM(amount), 0)::numeric AS s FROM treasury_movements
            WHERE "accountId" = $1 AND business_date = $2::date AND direction = 'IN'`,
          [box.id, TODAY],
        );
        expect(Number(s)).toBe(res.body.latestSubmission.cashIn);
      }
    });

    it('double submit with the SAME key at once: both succeed with ONE submission; two DIFFERENT keys: exactly one wins, the other is 409', async () => {
      const box = await freshBox('double');
      const key = k();
      const body = { accountId: box.id, businessDate: TODAY, countedAmount: '100.00' };
      const same = await Promise.all([submit(owner.token, body, key), submit(owner.token, body, key)]);
      expect(same.map((r) => r.status)).toEqual([200, 200]);
      expect(same[0].body.latestSubmission.id).toBe(same[1].body.latestSubmission.id);
      expect(await countOf(`SELECT count(*)::int AS n FROM cash_closing_submissions s JOIN cash_closings c ON c.id = s."cashClosingId" WHERE c."accountId" = $1`, [box.id])).toBe(1);

      const box2 = await freshBox('double2');
      const diff = await Promise.all([
        submit(owner.token, { accountId: box2.id, businessDate: TODAY, countedAmount: '90.00', reason: 'first of two' }),
        submit(owner.token, { accountId: box2.id, businessDate: TODAY, countedAmount: '95.00', reason: 'second of two' }),
      ]);
      expect(diff.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await countOf(`SELECT count(*)::int AS n FROM cash_closing_submissions s JOIN cash_closings c ON c.id = s."cashClosingId" WHERE c."accountId" = $1`, [box2.id])).toBe(1);
      expect(await countOf(`SELECT count(*)::int AS n FROM treasury_adjustments WHERE "accountId" = $1`, [box2.id])).toBe(1);
    });

    it('approve racing approve, and approve racing reject: one outcome, ONE movement at most', async () => {
      const box = await freshBox('decide');
      const sub = await submit(owner.token, { accountId: box.id, businessDate: TODAY, countedAmount: '90.00', reason: 'ten short' }).expect(200);
      // approver2 and the Owner are two distinct approvers (neither is the submitter's own approval problem: the owner IS the submitter,
      // so the owner is refused while approver2 exists) — race two approvals by the other approver and a rejection by the owner
      const [a1, a2, r1] = await Promise.all([
        approve(approver2.token, sub.body.id),
        approve(approver2.token, sub.body.id),
        reject(owner.token, sub.body.id, { reason: 'racing the approval' }),
      ]);
      const statuses = [a1.status, a2.status, r1.status];
      const [{ status }] = await q(`SELECT status FROM cash_closings WHERE id = $1`, [sub.body.id]);
      const movements = await countOf(`SELECT count(*)::int AS n FROM treasury_movements WHERE "accountId" = $1 AND category = 'CASH_CLOSE_DIFFERENCE'`, [box.id]);
      if (status === 'APPROVED') {
        expect(movements).toBe(1);
        expect(statuses.filter((s) => s === 200).length).toBeGreaterThanOrEqual(2); // the approvals (one real, one replay)
        expect(r1.status).toBe(409);
      } else {
        expect(status).toBe('REJECTED');
        expect(movements).toBe(0);
        expect(r1.status).toBe(200);
        expect(a1.status).toBe(409);
        expect(a2.status).toBe(409);
      }
      expect(statuses.every((s) => [200, 409].includes(s))).toBe(true);
    });
  });

  // ── payment methods and cash out, from the real money flows ──────────────── //

  describe('the day as recorded: collections per payment method and every cash outflow', () => {
    let clinic: OwnerFixture;
    let branch: string;
    let otherBranch: string;
    let box: TreasuryAccountRef;
    let bank: string;
    let day: string;

    const as = () => clinic.token;
    /** A finalised invoice of `amount` in branch `at` (two lines, so it can be refunded by service). */
    const invoice = async (amount: number, at = branch) => {
      const half = Math.round((amount / 2) * 100) / 100;
      const res = await post(as(), '/invoices', {
        items: [
          { description: 'Service A', quantity: 1, unitPrice: half },
          { description: 'Service B', quantity: 1, unitPrice: Math.round((amount - half) * 100) / 100 },
        ],
      }).expect(201);
      const id = (res.body.data ?? res.body).id as string;
      // A visit's invoice carries its branch; a manual one is given it here.
      await q(`UPDATE invoices SET "branchId" = $2 WHERE id = $1`, [id, at]);
      await post(as(), `/invoices/${id}/finalize`, {}).expect(200);
      return id;
    };
    const pay = async (body: Record<string, unknown>, at = branch, key = k()) => {
      const id = await invoice(Number(body.amount), at);
      const res = await post(as(), `/invoices/${id}/payments`, body, key).expect(200);
      return { invoiceId: id, paymentId: (res.body.data ?? res.body).payment.id as string };
    };
    const look = async () => (await preview(as(), box.id, day).expect(200)).body;
    const itemIds = async (paymentId: string) => {
      const res = await get(as(), `/refunds/invoice-context?paymentId=${paymentId}`).expect(200);
      return (res.body.data ?? res.body).items.map((i: { id: string }) => i.id) as string[];
    };
    const sumOut = (p: { cashOutItems: Array<{ amount: number }> }) =>
      Math.round(p.cashOutItems.reduce((s, i) => s + i.amount, 0) * 100) / 100;

    beforeAll(async () => {
      clinic = await createOwnerFixture(e2e, 'cc-flows');
      await trackFromTheStart(clinic.tenantId, clinic.token);
      // Invoices and treasury accounts must agree on the clinic's currency.
      await q(`INSERT INTO tenant_settings (tenant_id, currency) VALUES ($1, 'SAR')`, [clinic.tenantId]);
      branch = await makeBranch(clinic.tenantId, 'Flows branch', 'Asia/Riyadh');
      otherBranch = await makeBranch(clinic.tenantId, 'Flows other branch', 'Asia/Riyadh');
      day = localToday('Asia/Riyadh');
      box = await boxOf(clinic.tenantId, branch);
      bank = (await e2e.dataSource.transaction((m) => ensureDefaultBank(m, clinic.tenantId, 'SAR'))).id;
    }, 120_000);

    it('lists every invoice payment method in invoice order with what was collected, and cash out = refunds + expenses + deposits paid from the drawer only', async () => {
      // Collections: two cash, two card schemes, one split (cash + bank transfer), one cash in ANOTHER branch.
      const cashSale = await pay({ method: 'cash', amount: '500.00', amountReceived: '600.00' });
      const cardSale = await pay({ method: 'card', cardType: 'mada', amount: '300.00' });
      await pay({ method: 'card', cardType: 'visa', amount: '150.00' });
      const splitInvoice = await invoice(300);
      await post(
        as(),
        `/invoices/${splitInvoice}/payments`,
        {
          payments: [
            { method: 'cash', amount: '100.00', amountReceived: '100.00' },
            { method: 'bank_transfer', amount: '200.00' },
          ],
        },
        k(),
      ).expect(200);
      await pay({ method: 'cash', amount: '999.00', amountReceived: '999.00' }, otherBranch);

      // Outflows: a cash refund from the drawer, a card refund from the bank, a cash and a card
      // expense, and a deposit of drawer cash into the bank.
      await post(as(), '/refunds', { paymentId: cashSale.paymentId, amount: 50, treasuryAccountId: box.id, idempotencyKey: k() }).expect(201);
      await post(as(), '/refunds', { paymentId: cardSale.paymentId, amount: 40, treasuryAccountId: bank, idempotencyKey: k() }).expect(201);
      const cats = (await get(as(), '/expenses/categories').expect(200)).body;
      const cat = (cats.data ?? cats)[0].id as string;
      const expense = (method: string, amount: string, extra: object = {}) =>
        post(as(), '/expenses', { categoryId: cat, amount, incurredOn: day, payee: 'Supplier', branchId: branch, payNow: { method, paidOn: day, ...extra } }, k()).expect(200);
      await expense('cash', '70.00');
      await expense('card', '90.00', { treasuryAccountId: bank });
      await post(as(), '/treasury/transfers', { fromAccountId: box.id, toAccountId: bank, amount: '100.00', occurredOn: day }, k()).expect(200);

      const p = await look();
      // Cash position: only drawer money. 500 + 100 in; 50 + 70 + 100 out.
      expect({ opening: p.opening, cashIn: p.cashIn, cashOut: p.cashOut, expected: p.expected }).toEqual({
        opening: 0,
        cashIn: 600,
        cashOut: 220,
        expected: 380,
      });
      // Collected per method, invoice order; card per scheme; the other branch's 999 is not here.
      expect(p.collections.map((c: { method: string }) => c.method)).toEqual(['cash', 'card', 'bank_transfer', 'online']);
      const by = Object.fromEntries(p.collections.map((c: { method: string }) => [c.method, c]));
      expect(by.cash).toMatchObject({ amount: 600, count: 2 });
      expect(by.card).toMatchObject({ amount: 450, count: 2 });
      expect(by.card.cardTypes).toEqual([
        { cardType: 'mada', amount: 300, count: 1 },
        { cardType: 'gcc', amount: 0, count: 0 },
        { cardType: 'visa', amount: 150, count: 1 },
        { cardType: 'mastercard', amount: 0, count: 0 },
      ]);
      expect(by.bank_transfer).toMatchObject({ amount: 200, count: 1 });
      expect(by.online).toMatchObject({ amount: 0, count: 0 });
      // The grand total: the split invoice (100 cash + 200 transfer) counts once, refunds do not reduce it.
      expect(p.collectedTotal).toBe(1250);
      // The cash line IS the collection part of cash in.
      expect(by.cash.amount).toBe(p.cashIn);
      // Every outflow by reason, adding up to cash out; the card refund (40) and card expense (90) are absent.
      expect(p.cashOutItems).toEqual([
        { category: 'PATIENT_REFUND', amount: 50, count: 1 },
        { category: 'EXPENSE_PAYMENT', amount: 70, count: 1 },
        { category: 'TRANSFER', amount: 100, count: 1 },
      ]);
      expect(sumOut(p)).toBe(p.cashOut);
    });

    it('a by-service refund of a split invoice: the cash leg is cash out of the drawer and the card leg is not, whichever account is named', async () => {
      for (const named of ['bank', 'box'] as const) {
        const before = await look();
        const id = await invoice(200);
        const res = await post(
          as(),
          `/invoices/${id}/payments`,
          {
            payments: [
              { method: 'cash', amount: '120.00', amountReceived: '120.00' },
              { method: 'card', cardType: 'mada', amount: '80.00' },
            ],
          },
          k(),
        ).expect(200);
        const anchor = (res.body.data ?? res.body).payments[0].id as string;
        await post(
          as(),
          '/refunds/invoice',
          { paymentId: anchor, itemIds: await itemIds(anchor), expectedAmount: 200, treasuryAccountId: named === 'bank' ? bank : box.id },
          k(),
        ).expect(201);
        const after = await look();
        expect([named, after.cashIn - before.cashIn, after.cashOut - before.cashOut]).toEqual([named, 120, 120]);
        expect(sumOut(after)).toBe(after.cashOut);
        const rows = await q(
          `SELECT p.payment_method AS method, a.kind
             FROM refunds r JOIN payments p ON p.id = r."paymentId"
             JOIN treasury_movements mv ON mv.source_key = 'refund:' || r.id || ':paid'
             JOIN treasury_accounts a ON a.id = mv."accountId"
            WHERE r."invoiceId" = $1 ORDER BY p.payment_method`,
          [id],
        );
        expect(rows).toEqual([
          { method: 'card', kind: 'BANK' },
          { method: 'cash', kind: 'CASH_BOX' },
        ]);
      }
    });

    it('a replayed refund, expense or deposit (same Idempotency-Key) adds nothing to cash out', async () => {
      const sale = await pay({ method: 'cash', amount: '60.00', amountReceived: '60.00' });
      const refundKey = randomUUID();
      const expenseKey = k();
      const transferKey = k();
      const cats = (await get(as(), '/expenses/categories').expect(200)).body;
      const cat = (cats.data ?? cats)[0].id as string;
      const send = () =>
        Promise.all([
          post(as(), '/refunds', { paymentId: sale.paymentId, amount: 10, treasuryAccountId: box.id, idempotencyKey: refundKey }),
          post(as(), '/expenses', { categoryId: cat, amount: '5.00', incurredOn: day, payee: 'Replay', branchId: branch, payNow: { method: 'cash', paidOn: day } }, expenseKey),
          post(as(), '/treasury/transfers', { fromAccountId: box.id, toAccountId: bank, amount: '3.00', occurredOn: day }, transferKey),
        ]);
      const before = await look();
      const first = await send();
      expect(first.map((r) => r.status)).toEqual([201, 200, 200]);
      const once = await look();
      expect(Math.round((once.cashOut - before.cashOut) * 100) / 100).toBe(18);
      await send();
      await send();
      const again = await look();
      expect(again.cashOut).toBe(once.cashOut);
      expect(again.cashOutItems).toEqual(once.cashOutItems);
    });

    it('a card payment on an invoice with no branch is counted by the branch that took it, and the payments page agrees with the closes', async () => {
      const branchless = async (amount: number, body: object) => {
        const inv = (
          await post(as(), '/invoices', { items: [{ description: 'Counter sale', quantity: 1, unitPrice: amount }] }).expect(201)
        ).body;
        const id = (inv.data ?? inv).id as string;
        await post(as(), `/invoices/${id}/finalize`, {}).expect(200);
        await post(as(), `/invoices/${id}/payments`, body, k()).expect(200);
        return id;
      };
      const methods = (p: { collections: Array<{ method: string; amount: number }> }) =>
        Object.fromEntries(p.collections.map((c) => [c.method, c.amount]));
      const before = await look();

      await branchless(60, { method: 'card', cardType: 'mada', amount: '60.00', branchId: branch });
      // Mixed: the branch is named on the cash line only, and holds for the card line too.
      const mixed = await branchless(100, {
        payments: [
          { method: 'card', cardType: 'visa', amount: '70.00' },
          { method: 'cash', amount: '30.00', amountReceived: '50.00', branchId: branch },
        ],
      });
      const stored = await q(`SELECT DISTINCT "branchId" FROM payments WHERE "invoiceId" = $1`, [mixed]);
      expect(stored).toEqual([{ branchId: branch }]);

      const after = await look();
      expect(methods(after)).toEqual({
        ...methods(before),
        card: methods(before).card + 130,
        cash: methods(before).cash + 30,
      });
      expect(after.collectedTotal).toBe(before.collectedTotal + 160);
      expect(after.cashIn).toBe(before.cashIn + 30); // the card part never enters the drawer

      // A row stored before the branch was kept: placed by the cash part of the same mixed payment.
      await q(`UPDATE payments SET "branchId" = NULL WHERE "invoiceId" = $1`, [mixed]);
      expect(methods(await look())).toEqual(methods(after));
      await q(`UPDATE payments SET "branchId" = $2 WHERE "invoiceId" = $1`, [mixed, branch]);

      // Payments page (whole clinic) = the closes of its branches, method by method and in total.
      const otherBox = await boxOf(clinic.tenantId, otherBranch);
      const other = (await preview(as(), otherBox.id, day).expect(200)).body;
      const page = (await get(as(), `/payments/collections?from=${day}&to=${day}`).expect(200)).body;
      for (const m of ['cash', 'card', 'bank_transfer', 'online']) {
        expect([m, methods(page)[m]]).toEqual([m, methods(after)[m] + methods(other)[m]]);
      }
      expect(page.collectedTotal).toBe(after.collectedTotal + other.collectedTotal);
      expect(page.netTotal).toBe(Math.round((page.collectedTotal - page.refundedTotal) * 100) / 100);
    });

    it('a branch that is not this clinic\'s cannot be named on a card payment', async () => {
      const inv = (await post(as(), '/invoices', { items: [{ description: 'x', quantity: 1, unitPrice: 10 }] }).expect(201)).body;
      const id = (inv.data ?? inv).id as string;
      await post(as(), `/invoices/${id}/finalize`, {}).expect(200);
      await post(as(), `/invoices/${id}/payments`, { method: 'card', cardType: 'mada', amount: '10.00', branchId: branchA }, k()).expect(404);
      expect(await q(`SELECT 1 FROM payments WHERE "invoiceId" = $1`, [id])).toEqual([]);
    });

    it('the submitted close stores the same cash out the screen showed, and a zero difference closes the day', async () => {
      const p = await look();
      const res = await submit(as(), { accountId: box.id, businessDate: day, countedAmount: p.expected.toFixed(2) }).expect(200);
      expect(res.body.status).toBe('APPROVED');
      expect(res.body.latestSubmission).toMatchObject({
        openingAmount: p.opening,
        cashIn: p.cashIn,
        cashOut: p.cashOut,
        expectedAmount: p.expected,
        difference: 0,
      });
      // The closes table shows the same collections as the close itself.
      const list = (await get(as(), '/treasury/cash-closings').expect(200)).body;
      const row = list.data.find((c: { id: string }) => c.id === res.body.id);
      expect(row.collections).toEqual(p.collections);
      expect(row.collectedTotal).toBe(p.collectedTotal);
    });
  });
});
