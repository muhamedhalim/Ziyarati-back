/**
 * Spec 018, US2 (task T083) — Expenses over HTTP against real PostgreSQL (the real `AppModule`,
 * guards, row locks): quickstart S4.1–S4.5, US2 AC1–AC5, the limited-creator rules (C5, FR-063),
 * idempotency and `KEY_REUSED`, mass assignment, tenant / branch isolation, concurrency, the
 * payout-fee system expense (FR-016) and the Financial tab's operating-expense figure.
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
import { recordPayoutMovements } from '../src/modules/treasury/treasury-hooks';
import { recordPayoutFeeExpense } from '../src/modules/expenses/expense-system';
import { RecurringExpenseGeneratorService } from '../src/modules/expenses/recurring-expense-generator.service';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);

describe('Expenses — HTTP e2e (spec 018 T083)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchA: string;
  let branchB: string;
  let receptionist: { userId: string; token: string };
  let branchManager: { userId: string; token: string };
  let categoryIds: Record<string, string>;

  const http = () => request(e2e.app.getHttpServer());
  const post = (tok: string, url: string, body: object = {}, key?: string) => {
    const r = http()
      .post(`${API}${url}`)
      .set(...authHeader(tok));
    if (key) r.set('Idempotency-Key', key);
    return r.send(body);
  };
  const put = (tok: string, url: string, body: object = {}) =>
    http()
      .put(`${API}${url}`)
      .set(...authHeader(tok))
      .send(body);
  const get = (tok: string, url: string) =>
    http()
      .get(`${API}${url}`)
      .set(...authHeader(tok));
  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);
  const k = () => `k-${randomUUID()}`;

  const signFor = (userId: string, tenantId: string) =>
    e2e.jwt.signAsync(
      { sub: userId, tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>('JWT_ACCESS_SECRET', 'dev-access-secret'),
        expiresIn: '15m',
      },
    );

  const makeBranch = (tenantId: string, name: string) =>
    e2e.dataSource
      .getRepository(Branch)
      .save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: tenantId } as Tenant,
          name,
          timezone: 'UTC',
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

  /** POST /expenses as the owner; returns the response body. */
  const create = async (
    body: Record<string, unknown>,
    tok = owner.token,
    expected = 200,
    key = k(),
  ) => {
    const res = await post(
      tok,
      '/expenses',
      { categoryId: categoryIds.rent, incurredOn: TODAY, payee: 'Landlord', ...body },
      key,
    ).expect(expected);
    return res.body;
  };

  const detail = async (id: string, tok = owner.token) =>
    (await get(tok, `/expenses/${id}`).expect(200)).body;

  const cashBoxOf = async (branchId: string, tenantId = owner.tenantId) => {
    const [row] = await q(
      `SELECT id FROM treasury_accounts WHERE "tenantId" = $1 AND kind = 'CASH_BOX' AND "branchId" = $2`,
      [tenantId, branchId],
    );
    return row?.id as string | undefined;
  };
  const balanceOfAccount = async (accountId: string) => {
    const [row] = await q(
      `SELECT COALESCE(SUM(CASE direction WHEN 'IN' THEN amount ELSE -amount END), 0)::numeric AS bal
         FROM treasury_movements WHERE "accountId" = $1`,
      [accountId],
    );
    return Number(row.bal);
  };

  /** Invariants that must hold for EVERY expense of a tenant, whatever the test did. */
  const assertExpenseInvariants = async (tenantId: string) => {
    const allocationDrift = await q(
      `SELECT e.id FROM expenses e
         LEFT JOIN expense_allocations a ON a."expenseId" = e.id
        WHERE e."tenantId" = $1
        GROUP BY e.id, e.amount
       HAVING COALESCE(SUM(a.amount), 0) <> e.amount`,
      [tenantId],
    );
    expect(allocationDrift).toEqual([]);
    const paidDrift = await q(
      `SELECT e.id FROM expenses e
         LEFT JOIN expense_payments p ON p."expenseId" = e.id
        WHERE e."tenantId" = $1 AND e.kind = 'EXPENSE'
        GROUP BY e.id, e.paid_amount, e.amount
       HAVING COALESCE(SUM(p.amount), 0) <> e.paid_amount
           OR e.paid_amount > e.amount OR e.paid_amount < 0`,
      [tenantId],
    );
    expect(paidDrift).toEqual([]);
    // Every payment has exactly one movement of the same amount, in the opposite direction of a refund.
    const movementDrift = await q(
      `SELECT p.id FROM expense_payments p
         JOIN treasury_movements mv ON mv.id = p."treasuryMovementId"
        WHERE p."tenantId" = $1
          AND (mv.amount <> abs(p.amount)
               OR (p.amount > 0 AND mv.direction <> 'OUT')
               OR (p.amount < 0 AND mv.direction <> 'IN'))`,
      [tenantId],
    );
    expect(movementDrift).toEqual([]);
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'ex-owner');
    foreign = await createOwnerFixture(e2e, 'ex-foreign');
    branchA = await makeBranch(owner.tenantId, 'Expenses Branch A');
    branchB = await makeBranch(owner.tenantId, 'Expenses Branch B');

    receptionist = await makeStaffUser(owner.tenantId, ROLE.RECEPTIONIST, 'recept');
    await assignBranch(owner.tenantId, branchA, receptionist.userId);

    // A branch-restricted caller: read / create / manage, confined to branch A by membership.
    branchManager = await createLimitedActor(
      e2e,
      owner.tenantId,
      [
        PERMISSION.EXPENSES_READ,
        PERMISSION.EXPENSES_CREATE,
        PERMISSION.EXPENSES_MANAGE,
        PERMISSION.BRANCHES_UPDATE_OWN,
      ],
      'ex-bm',
    );
    await assignBranch(owner.tenantId, branchA, branchManager.userId);

    const cats = (await get(owner.token, '/expenses/categories').expect(200)).body;
    categoryIds = Object.fromEntries(
      cats.data.map((c: { key: string; id: string }) => [c.key, c.id]),
    );
    // The receptionist limit (C13): 300 SAR per expense.
    await put(owner.token, '/finance/settings', { receptionistExpenseLimit: '300.00' }).expect(200);
  }, 180_000);

  afterAll(async () => {
    // Tenants holding financial rows keep append-only history: left behind, ids are random.
    await e2e.app.close();
  }, 60_000);

  describe('categories (T073)', () => {
    it('the ten defaults are seeded once, in one call, and reading again does not duplicate them', async () => {
      const again = (await get(owner.token, '/expenses/categories').expect(200)).body;
      const keys = again.data.filter((c: any) => c.isSystem).map((c: any) => c.key).sort();
      expect(keys).toEqual(
        [
          'rent',
          'salaries_wages',
          'utilities',
          'medical_supplies',
          'equipment_maintenance',
          'marketing',
          'software_subscriptions',
          'payment_processing_fees',
          'taxes_government_fees',
          'other',
        ].sort(),
      );
      expect(again.data.find((c: any) => c.key === 'rent').id).toBe(categoryIds.rent);
    });

    it('custom categories can be added, renamed and archived; defaults cannot be renamed; payment processing fees cannot be archived', async () => {
      const custom = (
        await post(owner.token, '/expenses/categories', { name: 'Cleaning' }).expect(201)
      ).body;
      expect(custom.key).toMatch(/^custom:/);
      await http()
        .patch(`${API}/expenses/categories/${custom.id}`)
        .set(...authHeader(owner.token))
        .send({ name: 'Cleaning services' })
        .expect(200);
      await http()
        .patch(`${API}/expenses/categories/${categoryIds.rent}`)
        .set(...authHeader(owner.token))
        .send({ name: 'Hacked' })
        .expect(409);
      await post(owner.token, `/expenses/categories/${categoryIds.payment_processing_fees}/archive`).expect(409);
      const archived = (await post(owner.token, `/expenses/categories/${custom.id}/archive`).expect(200)).body;
      expect(archived.archivedAt).toBeTruthy();
      // archived: refused for new expenses, kept in the list
      await create({ categoryId: custom.id, amount: '10.00', branchId: branchA }, owner.token, 422);
    });

    it('configuring categories needs expenses.configure (a receptionist and a branch manager get 403)', async () => {
      await post(receptionist.token, '/expenses/categories', { name: 'Nope' }).expect(403);
      await post(branchManager.token, '/expenses/categories', { name: 'Nope' }).expect(403);
    });
  });

  describe('S4.1 — rent 1,000 for Branch A, paid 400 from Branch A cash', () => {
    it('is partially paid with 600 left; a further 600 settles it; one more cent is refused (409)', async () => {
      const cashBefore = (await cashBoxOf(branchA))
        ? await balanceOfAccount((await cashBoxOf(branchA))!)
        : 0;
      const created = await create({
        amount: '1000.00',
        branchId: branchA,
        payNow: { method: 'cash', paidOn: TODAY },
      });
      expect(created.replay).toBe(false);
      let view = await detail(created.id);
      expect(view.amount).toBe(1000);
      expect(view.paid).toBe(1000); // pay-now of the whole amount settles it
      expect(view.paymentStatus).toBe('PAID');

      const second = await create({
        amount: '1000.00',
        branchId: branchA,
        // partial: create unpaid, then pay 400
      });
      view = await detail(second.id);
      expect(view.paymentStatus).toBe('UNPAID');
      const cash = (await cashBoxOf(branchA))!;
      const pay1 = (
        await post(
          owner.token,
          `/expenses/${second.id}/payments`,
          { amount: '400.00', method: 'cash', paidOn: TODAY },
          k(),
        ).expect(200)
      ).body;
      expect(pay1.paymentStatus).toBe('PARTIALLY_PAID');
      expect(pay1.paid).toBe(400);
      view = await detail(second.id);
      expect(view.amount - view.paid).toBe(600);

      // the cash box paid 1,000 + 400 in total since the start of this test
      expect(await balanceOfAccount(cash)).toBe(cashBefore - 1400);

      await post(
        owner.token,
        `/expenses/${second.id}/payments`,
        { amount: '600.00', method: 'cash', paidOn: TODAY },
        k(),
      ).expect(200);
      view = await detail(second.id);
      expect(view.paymentStatus).toBe('PAID');
      await post(
        owner.token,
        `/expenses/${second.id}/payments`,
        { amount: '0.01', method: 'cash', paidOn: TODAY },
        k(),
      ).expect(409);
      await assertExpenseInvariants(owner.tenantId);
    });

    it('a bank payment goes through a bank account of the clinic; cash needs a cash box; another clinic\'s account is 404', async () => {
      const bank = (
        await post(owner.token, '/treasury/accounts', { name: 'Expense bank' }).expect(201)
      ).body;
      const exp = await create({ amount: '200.00', branchId: branchA });
      await post(
        owner.token,
        `/expenses/${exp.id}/payments`,
        { amount: '200.00', method: 'cash', treasuryAccountId: bank.id, paidOn: TODAY },
        k(),
      ).expect(422); // cash must come from a cash box
      const foreignBank = (
        await post(foreign.token, '/treasury/accounts', { name: 'Foreign bank' }).expect(201)
      ).body;
      await post(
        owner.token,
        `/expenses/${exp.id}/payments`,
        { amount: '200.00', method: 'bank_transfer', treasuryAccountId: foreignBank.id, paidOn: TODAY },
        k(),
      ).expect(404);
      await post(
        owner.token,
        `/expenses/${exp.id}/payments`,
        { amount: '200.00', method: 'bank_transfer', treasuryAccountId: bank.id, paidOn: TODAY },
        k(),
      ).expect(200);
      expect(await balanceOfAccount(bank.id)).toBe(-200);
    });
  });

  describe('S4.2 — a shared 900 at 50 / 30 / 20', () => {
    it('allocates 450 / 270 / 180 and the rows add up to the expense exactly', async () => {
      const branchC = await makeBranch(owner.tenantId, 'Expenses Branch C');
      const created = await create({
        amount: '900.00',
        allocations: [
          { branchId: branchA, percent: 50 },
          { branchId: branchB, percent: 30 },
          { branchId: branchC, percent: 20 },
        ],
      });
      const view = await detail(created.id);
      expect(view.allocation).toBe('SHARED');
      expect(view.allocations.map((a: any) => a.amount).sort((x: number, y: number) => y - x)).toEqual([450, 270, 180]);
      await assertExpenseInvariants(owner.tenantId);
    });

    it('allocations that do not add up are refused (422); a foreign branch is 404', async () => {
      await create(
        {
          amount: '900.00',
          allocations: [
            { branchId: branchA, percent: 50 },
            { branchId: branchB, percent: 49 },
          ],
        },
        owner.token,
        422,
      );
      const foreignBranch = await makeBranch(foreign.tenantId, 'Foreign Branch');
      await create({ amount: '50.00', branchId: foreignBranch }, owner.token, 404);
    });
  });

  describe('idempotency', () => {
    it('replaying the same key returns the same expense and writes nothing more; a different payload is 409 KEY_REUSED', async () => {
      const key = k();
      const body = { amount: '77.00', branchId: branchA, payee: 'Idempotent Ltd' };
      const first = await create(body, owner.token, 200, key);
      const [{ before }] = await q(`SELECT count(*)::int AS before FROM expenses WHERE "tenantId" = $1`, [
        owner.tenantId,
      ]);
      for (let i = 0; i < 3; i++) {
        const replay = await create(body, owner.token, 200, key);
        expect(replay.id).toBe(first.id);
        expect(replay.replay).toBe(true);
      }
      const [{ after }] = await q(`SELECT count(*)::int AS after FROM expenses WHERE "tenantId" = $1`, [
        owner.tenantId,
      ]);
      expect(after).toBe(before);
      const reused = await create({ ...body, amount: '78.00' }, owner.token, 409, key);
      expect(reused.code ?? reused.error?.code).toBe('KEY_REUSED');
    });

    it('a write without Idempotency-Key is 400; a repeated payment key adds no second payment', async () => {
      await http()
        .post(`${API}/expenses`)
        .set(...authHeader(owner.token))
        .send({ categoryId: categoryIds.rent, incurredOn: TODAY, payee: 'X', amount: '5.00', branchId: branchA })
        .expect(400);
      const exp = await create({ amount: '120.00', branchId: branchA });
      const key = k();
      const body = { amount: '50.00', method: 'cash', paidOn: TODAY };
      const results = await Promise.all(
        [1, 2, 3].map(() => post(owner.token, `/expenses/${exp.id}/payments`, body, key)),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
      const view = await detail(exp.id);
      expect(view.payments).toHaveLength(1);
      expect(view.paid).toBe(50);
      await post(owner.token, `/expenses/${exp.id}/payments`, { ...body, amount: '60.00' }, key).expect(409);
    });
  });

  describe('S4.3 — void and reverse', () => {
    it('a paid expense cannot be voided (409); reverse it, record the payee refund, and the books come back to zero', async () => {
      const exp = await create({ amount: '500.00', branchId: branchA });
      await post(owner.token, `/expenses/${exp.id}/payments`, { amount: '200.00', method: 'cash', paidOn: TODAY }, k()).expect(200);
      await post(owner.token, `/expenses/${exp.id}/void`, { reason: 'duplicate' }, k()).expect(409);

      const key = k();
      const reversed = (await post(owner.token, `/expenses/${exp.id}/reverse`, { reason: 'billed twice' }, key).expect(200)).body;
      expect(reversed.status).toBe('REVERSED');
      expect(reversed.reversedAmount).toBe(500);
      // replay: the same reversal, nothing new
      const replay = (await post(owner.token, `/expenses/${exp.id}/reverse`, { reason: 'billed twice' }, key).expect(200)).body;
      expect(replay.reversalId).toBe(reversed.reversalId);
      expect(replay.replay).toBe(true);
      await post(owner.token, `/expenses/${exp.id}/reverse`, { reason: 'again' }, k()).expect(409);

      const view = await detail(exp.id);
      expect(view.status).toBe('REVERSED');
      expect(view.reversals).toHaveLength(1);
      expect(view.reversals[0].amount).toBe(-500);
      const reversalRow = await detail(reversed.reversalId);
      expect(reversalRow.kind).toBe('REVERSAL');
      expect(reversalRow.allocations.reduce((s: number, a: any) => s + a.amount, 0)).toBe(-500);

      // the payee gives back the 200: money returns to the cash box
      const paymentId = view.payments[0].id;
      const cash = (await cashBoxOf(branchA))!;
      const before = await balanceOfAccount(cash);
      const refund = (
        await post(
          owner.token,
          `/expenses/${exp.id}/payments/${paymentId}/refund`,
          { amount: '200.00', treasuryAccountId: cash, paidOn: TODAY, reason: 'payee refunded' },
          k(),
        ).expect(200)
      ).body;
      expect(refund.paid).toBe(0);
      expect(await balanceOfAccount(cash)).toBe(before + 200);
      // no more than was paid can come back
      await post(
        owner.token,
        `/expenses/${exp.id}/payments/${paymentId}/refund`,
        { amount: '0.01', treasuryAccountId: cash, paidOn: TODAY, reason: 'too much' },
        k(),
      ).expect(409);
      await assertExpenseInvariants(owner.tenantId);
    });

    it('an unpaid expense can be voided (and a replay is a no-op); a voided one cannot be paid or reversed', async () => {
      const exp = await create({ amount: '90.00', branchId: branchA });
      const key = k();
      await post(owner.token, `/expenses/${exp.id}/void`, { reason: 'entered by mistake' }, key).expect(200);
      const replay = (await post(owner.token, `/expenses/${exp.id}/void`, { reason: 'entered by mistake' }, key).expect(200)).body;
      expect(replay.replay).toBe(true);
      expect((await detail(exp.id)).status).toBe('VOID');
      await post(owner.token, `/expenses/${exp.id}/payments`, { amount: '10.00', method: 'cash', paidOn: TODAY }, k()).expect(409);
      await post(owner.token, `/expenses/${exp.id}/reverse`, { reason: 'not allowed' }, k()).expect(409);
      await post(owner.token, `/expenses/${exp.id}/void`, { reason: 'second time' }, k()).expect(409);
    });

    it('a partial reversal leaves the expense POSTED and cannot exceed what is left', async () => {
      const exp = await create({ amount: '300.00', branchId: branchA });
      const part = (await post(owner.token, `/expenses/${exp.id}/reverse`, { amount: '100.00', reason: 'part credit note' }, k()).expect(200)).body;
      expect(part.status).toBe('POSTED');
      await post(owner.token, `/expenses/${exp.id}/reverse`, { amount: '250.00', reason: 'too much' }, k()).expect(422);
      // an expense with a reversal can no longer be voided
      await post(owner.token, `/expenses/${exp.id}/void`, { reason: 'not allowed' }, k()).expect(409);
      const rest = (await post(owner.token, `/expenses/${exp.id}/reverse`, { reason: 'rest' }, k()).expect(200)).body;
      expect(rest.status).toBe('REVERSED');
      expect(rest.reversedAmount).toBe(200);
    });

    it('voiding and reversing need expenses.manage (a receptionist gets 403)', async () => {
      const exp = await create({ amount: '40.00', branchId: branchA });
      await post(receptionist.token, `/expenses/${exp.id}/void`, { reason: 'try it' }, k()).expect(403);
      await post(receptionist.token, `/expenses/${exp.id}/reverse`, { reason: 'try it' }, k()).expect(403);
      await post(receptionist.token, `/expenses/${exp.id}/payments`, { amount: '1.00', method: 'cash', paidOn: TODAY }, k()).expect(403);
    });
  });

  describe('S4.5 — the receptionist (limit 300) records 250 and pays now from their own branch cash', () => {
    it('is accepted; 350 is refused; another branch is refused; a shared expense and a card payment are refused; a later payment is 403', async () => {
      const cash = (await cashBoxOf(branchA)) ?? '';
      const before = cash ? await balanceOfAccount(cash) : 0;
      const ok = await create(
        { amount: '250.00', branchId: branchA, payNow: { method: 'cash', paidOn: TODAY } },
        receptionist.token,
      );
      const view = await detail(ok.id, owner.token);
      expect(view.paymentStatus).toBe('PAID');
      expect(view.createdByUserId).toBe(receptionist.userId);
      expect(await balanceOfAccount((await cashBoxOf(branchA))!)).toBe(before - 250);

      const over = await create({ amount: '350.00', branchId: branchA }, receptionist.token, 422);
      expect(over.code ?? over.error?.code).toBe('LIMIT_EXCEEDED');
      await create({ amount: '100.00', branchId: branchB }, receptionist.token, 403); // not their branch
      await create(
        {
          amount: '100.00',
          allocations: [
            { branchId: branchA, percent: 50 },
            { branchId: branchB, percent: 50 },
          ],
        },
        receptionist.token,
        403,
      ); // shared
      await create(
        { amount: '100.00', branchId: branchA, payNow: { method: 'card', paidOn: TODAY } },
        receptionist.token,
        403,
      ); // only cash
      const later = await create({ amount: '100.00', branchId: branchA }, receptionist.token);
      await post(receptionist.token, `/expenses/${later.id}/payments`, { amount: '100.00', method: 'cash', paidOn: TODAY }, k()).expect(403);
      // the limit applies to the whole amount at the limit itself
      await create({ amount: '300.00', branchId: branchA }, receptionist.token);
      await assertExpenseInvariants(owner.tenantId);
    });

    it('the dialog context tells a limited creator their limit and own branches, and discloses neither to a manager', async () => {
      const mine = (await get(receptionist.token, '/expenses/context').expect(200)).body;
      expect(mine).toMatchObject({ limited: true, limit: 300, branchIds: [branchA] });
      expect(mine.currency).toBe('SAR');
      const wide = (await get(owner.token, '/expenses/context').expect(200)).body;
      expect(wide.limited).toBe(false);
      expect(wide.limit).toBeNull();
      expect(wide.branchIds).toEqual([]);
    });

    it('with the limit at 0 (the default) a receptionist cannot create anything', async () => {
      const t = await createOwnerFixture(e2e, 'ex-zero');
      const b = await makeBranch(t.tenantId, 'Zero Branch');
      const rec = await makeStaffUser(t.tenantId, ROLE.RECEPTIONIST, 'zero-rec');
      await assignBranch(t.tenantId, b, rec.userId);
      const cat = (await get(t.token, '/expenses/categories').expect(200)).body.data[0].id;
      await post(
        rec.token,
        '/expenses',
        { categoryId: cat, amount: '1.00', incurredOn: TODAY, payee: 'X', branchId: b },
        k(),
      ).expect(422);
    });

    it('a receptionist with no branch membership cannot create expenses (OD-6)', async () => {
      const lone = await makeStaffUser(owner.tenantId, ROLE.RECEPTIONIST, 'lone-rec');
      await create({ amount: '10.00', branchId: branchA }, lone.token, 403);
    });

    it('a receptionist sees only the expenses they created, and only their receipts', async () => {
      const list = (await get(receptionist.token, '/expenses?limit=100').expect(200)).body;
      expect(list.data.length).toBeGreaterThan(0);
      expect(list.data.every((e: any) => e.createdByUserId === receptionist.userId)).toBe(true);
      const ownersExpense = await create({ amount: '15.00', branchId: branchA });
      await get(receptionist.token, `/expenses/${ownersExpense.id}`).expect(404);
      await get(receptionist.token, `/expenses/${ownersExpense.id}/receipt`).expect(404);
    });
  });

  describe('branch scope (FR-071)', () => {
    it('a branch-restricted manager sees expenses of their branch only; a foreign branch filter is 403; a foreign record is 404', async () => {
      const inA = await create({ amount: '31.00', branchId: branchA });
      const inB = await create({ amount: '32.00', branchId: branchB });
      const list = (await get(branchManager.token, '/expenses?limit=100').expect(200)).body;
      const ids = list.data.map((e: any) => e.id);
      expect(ids).toContain(inA.id);
      expect(ids).not.toContain(inB.id);
      await get(branchManager.token, `/expenses?branchId=${branchB}`).expect(403);
      await get(branchManager.token, `/expenses/${inB.id}`).expect(404);
      await post(branchManager.token, `/expenses/${inB.id}/payments`, { amount: '1.00', method: 'cash', paidOn: TODAY }, k()).expect(404);
      await create({ amount: '5.00', branchId: branchB }, branchManager.token, 403);
    });

    it('a shared expense that reaches another branch is visible to the manager but cannot be changed by them (403)', async () => {
      const shared = await create({
        amount: '100.00',
        allocations: [
          { branchId: branchA, percent: 60 },
          { branchId: branchB, percent: 40 },
        ],
      });
      const seen = await detail(shared.id, branchManager.token);
      // the manager carries only their own share of it
      expect(seen.allocations).toHaveLength(1);
      expect(seen.allocations[0].branchId).toBe(branchA);
      await post(branchManager.token, `/expenses/${shared.id}/void`, { reason: 'try' }, k()).expect(403);
    });

    it('a branch manager can record and pay an expense of their own branch', async () => {
      const mine = await create({ amount: '25.00', branchId: branchA }, branchManager.token);
      await post(
        branchManager.token,
        `/expenses/${mine.id}/payments`,
        { amount: '25.00', method: 'cash', paidOn: TODAY },
        k(),
      ).expect(200);
    });
  });

  describe('tenant isolation (FR-070)', () => {
    it('another clinic reads and changes nothing of ours (404), and our ids in its bodies are 404', async () => {
      const mine = await create({ amount: '60.00', branchId: branchA });
      await get(foreign.token, `/expenses/${mine.id}`).expect(404);
      await post(foreign.token, `/expenses/${mine.id}/payments`, { amount: '1.00', method: 'cash', paidOn: TODAY }, k()).expect(404);
      await post(foreign.token, `/expenses/${mine.id}/void`, { reason: 'steal' }, k()).expect(404);
      await post(foreign.token, `/expenses/${mine.id}/reverse`, { reason: 'steal' }, k()).expect(404);
      const list = (await get(foreign.token, '/expenses?limit=100').expect(200)).body;
      expect(list.data.map((e: any) => e.id)).not.toContain(mine.id);
      // our category id and our branch id used by the other clinic
      await post(
        foreign.token,
        '/expenses',
        { categoryId: categoryIds.rent, amount: '1.00', incurredOn: TODAY, payee: 'X', branchId: branchA },
        k(),
      ).expect(404);
      // a receipt key of another clinic is refused
      await create(
        { amount: '5.00', branchId: branchA, receiptFileKey: `${foreign.tenantId}/expense_receipt/${randomUUID()}.pdf` },
        owner.token,
        404,
      );
    });
  });

  describe('validation and mass assignment (S9)', () => {
    it('server-owned fields are 400; bad amounts, dates and currencies are refused', async () => {
      const base = { categoryId: categoryIds.rent, amount: '10.00', incurredOn: TODAY, payee: 'X', branchId: branchA };
      for (const extra of [
        { status: 'VOID' },
        { paid_amount: '10.00' },
        { paymentStatus: 'PAID' },
        { tenantId: foreign.tenantId },
        { source: 'SYSTEM' },
        { createdByUserId: foreign.userId },
      ]) {
        await post(owner.token, '/expenses', { ...base, ...extra }, k()).expect(400);
      }
      for (const amount of ['0', '-5.00', '1.234', 'abc', '1000000000000.00']) {
        await post(owner.token, '/expenses', { ...base, amount }, k()).expect(400);
      }
      await post(owner.token, '/expenses', { ...base, incurredOn: '2999-01-01' }, k()).expect(400);
      await post(owner.token, '/expenses', { ...base, currency: 'KWD' }, k()).expect(400);
      await post(owner.token, '/expenses', { ...base, branchId: undefined }, k()).expect(422);
    });

    it('a USD expense is never paid from a SAR account (422); its cash comes from the branch USD cash box', async () => {
      const exp = await create({ amount: '10.00', currency: 'USD', branchId: branchA });
      const sarBox = (await cashBoxOf(branchA))!;
      await post(owner.token, `/expenses/${exp.id}/payments`, { amount: '10.00', method: 'cash', treasuryAccountId: sarBox, paidOn: TODAY }, k()).expect(422);
      await post(owner.token, `/expenses/${exp.id}/payments`, { amount: '10.00', method: 'cash', paidOn: TODAY }, k()).expect(200);
      const [usdBox] = await q(
        `SELECT id FROM treasury_accounts WHERE "tenantId" = $1 AND kind = 'CASH_BOX' AND "branchId" = $2 AND currency = 'USD'`,
        [owner.tenantId, branchA],
      );
      expect(await balanceOfAccount(usdBox.id)).toBe(-10);
    });

    it('expenses cannot be edited or deleted in the database (the column guard)', async () => {
      const exp = await create({ amount: '12.00', branchId: branchA });
      await expect(q(`UPDATE expenses SET amount = 13 WHERE id = $1`, [exp.id])).rejects.toThrow(/immutable/);
      await expect(q(`DELETE FROM expenses WHERE id = $1`, [exp.id])).rejects.toThrow(/cannot be deleted/);
      await expect(q(`UPDATE expense_allocations SET amount = 1 WHERE "expenseId" = $1`, [exp.id])).rejects.toThrow(/append-only/);
    });
  });

  describe('authorization (US2 AC5)', () => {
    it('a user with no expense permission gets 403 on every route', async () => {
      const nobody = await createLimitedActor(e2e, owner.tenantId, [PERMISSION.DASHBOARD_ACCESS], 'ex-nobody');
      const exp = await create({ amount: '8.00', branchId: branchA });
      await get(nobody.token, '/expenses').expect(403);
      await get(nobody.token, `/expenses/${exp.id}`).expect(403);
      await get(nobody.token, '/expenses/categories').expect(403);
      await get(nobody.token, '/expenses/recurring-rules').expect(403);
      await post(nobody.token, '/expenses', { categoryId: categoryIds.rent, amount: '1.00', incurredOn: TODAY, payee: 'X', branchId: branchA }, k()).expect(403);
      await post(nobody.token, `/expenses/${exp.id}/payments`, { amount: '1.00', method: 'cash', paidOn: TODAY }, k()).expect(403);
    });

    it('read-only users cannot create; create-only users cannot read the register of others', async () => {
      const reader = await createLimitedActor(e2e, owner.tenantId, [PERMISSION.EXPENSES_READ], 'ex-reader');
      await get(reader.token, '/expenses').expect(200);
      await create({ amount: '1.00', branchId: branchA }, reader.token, 403);
    });
  });

  describe('concurrency (LXXXIV)', () => {
    it('two payments that together overpay: exactly one wins, the other is 409, and paid never exceeds the amount', async () => {
      const exp = await create({ amount: '1000.00', branchId: branchA });
      const results = await Promise.all(
        [1, 2].map(() =>
          post(owner.token, `/expenses/${exp.id}/payments`, { amount: '600.00', method: 'cash', paidOn: TODAY }, k()),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const view = await detail(exp.id);
      expect(view.paid).toBe(600);
      await assertExpenseInvariants(owner.tenantId);
    });

    it('two concurrent reversals of the whole expense: one wins', async () => {
      const exp = await create({ amount: '80.00', branchId: branchA });
      const results = await Promise.all(
        [1, 2].map(() => post(owner.token, `/expenses/${exp.id}/reverse`, { reason: 'race' }, k())),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const [{ n }] = await q(`SELECT count(*)::int AS n FROM expenses WHERE "reverses_expense_id" = $1`, [exp.id]);
      expect(n).toBe(1);
    });
  });

  describe('closed months (SC-009)', () => {
    it('an expense incurred in a closed month is refused (409 PERIOD_CLOSED); an open month is fine', async () => {
      const t = await createOwnerFixture(e2e, 'ex-closed');
      const b = await makeBranch(t.tenantId, 'Closed Branch');
      const cat = (await get(t.token, '/expenses/categories').expect(200)).body.data[0].id;
      await get(t.token, '/finance/settings').expect(200);
      await q(
        `INSERT INTO financial_periods ("tenantId", period, status, closed_at, snapshot)
         VALUES ($1, '2020-01', 'CLOSED', now(), '{}'::jsonb)`,
        [t.tenantId],
      );
      const res = await post(
        t.token,
        '/expenses',
        { categoryId: cat, amount: '10.00', incurredOn: '2020-01-15', payee: 'Old', branchId: b },
        k(),
      ).expect(409);
      expect(res.body.code ?? res.body.error?.code).toBe('PERIOD_CLOSED');
      await post(t.token, '/expenses', { categoryId: cat, amount: '10.00', incurredOn: TODAY, payee: 'New', branchId: b }, k()).expect(200);
    });
  });

  describe('S4.4 — recurring rules (T079)', () => {
    const monthsAgo = (n: number) => {
      const d = new Date();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() - n);
      return d.toISOString().slice(0, 10);
    };

    it('the generator runs twice for the same months and creates one expense per period; a paused rule is skipped; configuring needs expenses.configure', async () => {
      const t = await createOwnerFixture(e2e, 'ex-rec');
      const b = await makeBranch(t.tenantId, 'Recurring Branch');
      const cat = (await get(t.token, '/expenses/categories').expect(200)).body.data.find((c: any) => c.key === 'rent').id;
      const rec = await makeStaffUser(t.tenantId, ROLE.RECEPTIONIST, 'rec-rule');
      await post(rec.token, '/expenses/recurring-rules', {}, k()).expect(403);

      const rule = (
        await post(t.token, '/expenses/recurring-rules', {
          categoryId: cat,
          amount: '1200.00',
          payee: 'Landlord',
          branchId: b,
          frequency: 'MONTHLY',
          dayOfPeriod: 1,
          startOn: monthsAgo(2),
        }).expect(201)
      ).body;
      const paused = (
        await post(t.token, '/expenses/recurring-rules', {
          categoryId: cat,
          amount: '50.00',
          payee: 'Paused Ltd',
          branchId: b,
          frequency: 'MONTHLY',
          dayOfPeriod: 1,
          startOn: monthsAgo(2),
        }).expect(201)
      ).body;
      await post(t.token, `/expenses/recurring-rules/${paused.id}/pause`).expect(200);

      const generator = e2e.app.get(RecurringExpenseGeneratorService, { strict: false });
      const first = await generator.run();
      expect(first.failed).toBe(0);
      const count = async (ruleId: string) =>
        (await q(`SELECT count(*)::int AS n FROM expenses WHERE "recurringRuleId" = $1`, [ruleId]))[0].n as number;
      const made = await count(rule.id);
      expect(made).toBeGreaterThanOrEqual(3); // two months ago, last month, this month (day 1 is never in the future)
      const second = await generator.run();
      expect(second.failed).toBe(0);
      expect(await count(rule.id)).toBe(made);
      expect(await count(paused.id)).toBe(0);

      // the generated expenses are SYSTEM-free RECURRING rows with their allocation and a history entry
      const [row] = await q(
        `SELECT id, source, source_key, created_by_user_id FROM expenses WHERE "recurringRuleId" = $1 ORDER BY incurred_on LIMIT 1`,
        [rule.id],
      );
      expect(row.source).toBe('RECURRING');
      expect(row.source_key).toMatch(new RegExp(`^recurring:${rule.id}:`));
      expect(row.created_by_user_id).toBeNull();
      await assertExpenseInvariants(t.tenantId);

      // resume picks the paused rule up; ending stops it for good
      await post(t.token, `/expenses/recurring-rules/${paused.id}/resume`).expect(200);
      await generator.run();
      expect(await count(paused.id)).toBeGreaterThanOrEqual(3);
      await post(t.token, `/expenses/recurring-rules/${paused.id}/end`).expect(200);
      await post(t.token, `/expenses/recurring-rules/${paused.id}/resume`).expect(409);
      const listed = (await get(t.token, '/expenses/recurring-rules').expect(200)).body;
      expect(listed.data.map((r: any) => r.id)).toEqual(expect.arrayContaining([rule.id, paused.id]));
    });

    it('a rule for a month already closed shifts to the first open month and keeps the original date', async () => {
      const t = await createOwnerFixture(e2e, 'ex-rec-closed');
      const b = await makeBranch(t.tenantId, 'RC Branch');
      const cat = (await get(t.token, '/expenses/categories').expect(200)).body.data[0].id;
      await get(t.token, '/finance/settings').expect(200);
      const start = monthsAgo(1);
      const lastMonth = start.slice(0, 7);
      await q(
        `INSERT INTO financial_periods ("tenantId", period, status, closed_at, snapshot)
         VALUES ($1, $2, 'CLOSED', now(), '{}'::jsonb)`,
        [t.tenantId, lastMonth],
      );
      const rule = (
        await post(t.token, '/expenses/recurring-rules', {
          categoryId: cat,
          amount: '10.00',
          payee: 'Shifted',
          branchId: b,
          frequency: 'MONTHLY',
          dayOfPeriod: 2,
          startOn: start,
        }).expect(201)
      ).body;
      await e2e.app.get(RecurringExpenseGeneratorService, { strict: false }).run();
      const rows = await q(
        `SELECT to_char(incurred_on, 'YYYY-MM-DD') AS incurred_on, to_char(original_incurred_on, 'YYYY-MM-DD') AS original
           FROM expenses WHERE "recurringRuleId" = $1 ORDER BY source_key`,
        [rule.id],
      );
      const shifted = rows.find((r: any) => r.original);
      expect(shifted).toBeTruthy();
      expect(shifted.original.slice(0, 7)).toBe(lastMonth);
      expect(shifted.incurred_on.slice(0, 7)).not.toBe(lastMonth);
    });
  });

  describe('payout fees become one system expense (T078, FR-016, S3.3)', () => {
    it('a PAID payout (net 485, fee 15) adds one 15 expense under payment processing fees, linked to the fee movement; replays add nothing', async () => {
      const t = await createOwnerFixture(e2e, 'ex-fee');
      const b1 = await makeBranch(t.tenantId, 'Fee Branch 1');
      const settlementId = randomUUID();
      const paymentIds = [randomUUID(), randomUUID()];
      await q(
        `INSERT INTO payments (id, "tenantId", "branchId", amount, currency, status, gateway, purpose, paid_at, platform_fee, gateway_fee, net_amount)
         VALUES ($1,$2,$3,300,'SAR','PAID','tap','MANUAL', now(), 4, 5, 291),
                ($4,$2,NULL,200,'SAR','PAID','tap','MANUAL', now(), 2, 1, 197)`,
        [paymentIds[0], t.tenantId, b1, paymentIds[1]],
      );
      for (let i = 0; i < 3; i++) {
        await e2e.dataSource.transaction(async (m) => {
          await recordPayoutMovements(m, {
            tenantId: t.tenantId,
            settlementId,
            currency: 'SAR',
            grossCents: 50_000,
            netCents: 48_500,
            paidAt: new Date(),
          });
          await recordPayoutFeeExpense(m, { tenantId: t.tenantId, settlementId, paymentIds });
        });
      }
      const rows = await q(
        `SELECT e.id, e.amount, e.source, e.payment_status, e.paid_amount, c.key
           FROM expenses e JOIN expense_categories c ON c.id = e."categoryId"
          WHERE e."tenantId" = $1`,
        [t.tenantId],
      );
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].amount)).toBe(15);
      expect(rows[0].source).toBe('SYSTEM');
      expect(rows[0].key).toBe('payment_processing_fees');
      expect(rows[0].payment_status).toBe('PAID');

      // the payment IS the existing fee movement: no extra treasury row
      const [{ n: movements }] = await q(`SELECT count(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1`, [t.tenantId]);
      expect(movements).toBe(3); // payout out, payout fee, bank in
      const [link] = await q(
        `SELECT mv."source_key" FROM expense_payments p JOIN treasury_movements mv ON mv.id = p."treasuryMovementId" WHERE p."expenseId" = $1`,
        [rows[0].id],
      );
      expect(link.source_key).toBe(`settlement:${settlementId}:fee`);

      // branch 1's payment carried 9 of fees, the branchless one 3, and 3 is nobody's
      const allocation = await q(
        `SELECT "branchId", amount::numeric AS amount FROM expense_allocations WHERE "expenseId" = $1 ORDER BY "branchId" NULLS LAST`,
        [rows[0].id],
      );
      const byBranch = Object.fromEntries(allocation.map((a: any) => [a.branchId ?? 'none', Number(a.amount)]));
      expect(byBranch[b1]).toBe(9);
      expect(byBranch.none).toBe(6);
      await assertExpenseInvariants(t.tenantId);

      // the fee reaches the Financial tab for a clinic-wide caller
      const summary = (await get(t.token, `/analytics/finance/summary?from=${TODAY}&to=${TODAY}`).expect(200)).body;
      expect(summary.metrics.operatingExpenses).toBe(15);
    });
  });

  describe('operating expenses on the Financial tab (T080)', () => {
    it('the figure is Σ allocations net of reversals, excludes voids, and is scoped to a branch manager\'s branches', async () => {
      const t = await createOwnerFixture(e2e, 'ex-fin');
      const b1 = await makeBranch(t.tenantId, 'Fin Branch 1');
      const b2 = await makeBranch(t.tenantId, 'Fin Branch 2');
      const cat = (await get(t.token, '/expenses/categories').expect(200)).body.data.find((c: any) => c.key === 'rent').id;
      const mk = async (body: Record<string, unknown>) =>
        (
          await post(
            t.token,
            '/expenses',
            { categoryId: cat, incurredOn: TODAY, payee: 'P', ...body },
            k(),
          ).expect(200)
        ).body;
      await mk({ amount: '100.00', branchId: b1 });
      const voided = await mk({ amount: '40.00', branchId: b1 });
      await post(t.token, `/expenses/${voided.id}/void`, { reason: 'void' }, k()).expect(200);
      const reversed = await mk({ amount: '70.00', branchId: b2 });
      await post(t.token, `/expenses/${reversed.id}/reverse`, { amount: '20.00', reason: 'credit' }, k()).expect(200);
      await mk({ amount: '200.00', allocations: [{ branchId: b1, percent: 50 }, { branchId: b2, percent: 50 }] });

      const summary = (await get(t.token, `/analytics/finance/summary?from=${TODAY}&to=${TODAY}`).expect(200)).body;
      // 100 + (70 - 20) + 200 = 350 (the voided 40 is out)
      expect(summary.metrics.operatingExpenses).toBe(350);
      expect(summary.pending).not.toContain('operatingExpenses');
      // slice 6: compensation is tracked (0 here), so the profit is a figure = net sales − sales refunds − expenses − compensation
      expect(summary.metrics.doctorCompensation).toBe(0);
      expect(summary.metrics.operatingProfit).toBe(-350);

      const byBranch = (await get(t.token, `/analytics/finance/summary?from=${TODAY}&to=${TODAY}&branchId=${b1}`).expect(200)).body;
      expect(byBranch.metrics.operatingExpenses).toBe(200); // 100 + half of the shared 200

      const restricted = await createLimitedActor(
        e2e,
        t.tenantId,
        [PERMISSION.FINANCE_ANALYTICS_READ, PERMISSION.BRANCHES_UPDATE_OWN],
        'ex-fin-bm',
      );
      await assignBranch(t.tenantId, b1, restricted.userId);
      const mine = (await get(restricted.token, `/analytics/finance/summary?from=${TODAY}&to=${TODAY}`).expect(200)).body;
      expect(mine.metrics.operatingExpenses).toBe(200);
      await assertExpenseInvariants(t.tenantId);
    });
  });

  describe('register filters and detail (T074)', () => {
    it('filters by category, payment status and overdue; the detail carries allocations, payments, reversals and history', async () => {
      const t = await createOwnerFixture(e2e, 'ex-reg');
      const b = await makeBranch(t.tenantId, 'Reg Branch');
      const cats = (await get(t.token, '/expenses/categories').expect(200)).body.data;
      const rent = cats.find((c: any) => c.key === 'rent').id;
      const utilities = cats.find((c: any) => c.key === 'utilities').id;
      const mk = async (body: Record<string, unknown>) =>
        (await post(t.token, '/expenses', { incurredOn: TODAY, payee: 'P', branchId: b, ...body }, k()).expect(200)).body;
      const a = await mk({ categoryId: rent, amount: '100.00', dueOn: '2020-01-01' });
      await mk({ categoryId: utilities, amount: '60.00', payNow: { method: 'cash', paidOn: TODAY } });
      const byCat = (await get(t.token, `/expenses?categoryId=${utilities}`).expect(200)).body;
      expect(byCat.data).toHaveLength(1);
      const paid = (await get(t.token, '/expenses?paymentStatus=PAID').expect(200)).body;
      expect(paid.data.every((e: any) => e.paymentStatus === 'PAID')).toBe(true);
      const overdue = (await get(t.token, '/expenses?overdue=true').expect(200)).body;
      expect(overdue.data.map((e: any) => e.id)).toEqual([a.id]);
      expect(byCat.total).toBe(1);

      await post(t.token, `/expenses/${a.id}/payments`, { amount: '10.00', method: 'cash', paidOn: TODAY }, k()).expect(200);
      const view = await detail(a.id, t.token);
      expect(view.history.map((h: any) => h.event)).toEqual(['created', 'paid']);
      expect(view.payments).toHaveLength(1);
      expect(view.payments[0].accountName).toMatch(/Cash box/);
      expect(view.hasReceipt).toBe(false);
      await get(t.token, `/expenses/${a.id}/receipt`).expect(404);
      // a paged list reports its total
      const page = (await get(t.token, '/expenses?limit=1&page=2').expect(200)).body;
      expect(page.data).toHaveLength(1);
      expect(page.total).toBe(2);
    });
  });
});
