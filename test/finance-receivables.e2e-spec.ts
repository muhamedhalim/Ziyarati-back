/**
 * Spec 018, US5 (task T047) — receivables under concurrency and replay, over HTTP against
 * real PostgreSQL (the real `AppModule`, real guards, real row locks):
 *
 *  - two concurrent counter payments for the remaining balance → one succeeds, one is
 *    refused, and `balance_due` never goes negative;
 *  - a refund racing a counter payment leaves a `balance_due` that equals the rule
 *    recomputed independently from the rows (`max(total − credited − (paid − returned), 0)`),
 *    whichever order the two committed in;
 *  - a replayed counter payment creates nothing;
 *  - invoice void: ok, replay, key reuse with another reason, a collected payment, another
 *    clinic, a missing key, and a caller without `invoices.manage`;
 *  - the branch scope of the new routes (uninvoiced visits, receivables, void).
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  cleanupTenant,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { createLimitedActor } from './utils/limited-actor';

import { Appointment } from '../src/entities/Calendar&Appointments/Appointment';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Customer } from '../src/entities/CRM/Customer';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { User } from '../src/entities/Auth&RBAC/User';
import { AppointmentSource, AppointmentStatus } from '../src/entities/enums';
import { PERMISSION, ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);

describe('Receivables — concurrency, idempotency and scope (spec 018 T047)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let scopeOwner: OwnerFixture;
  let branchId: string;
  let receptionist: string;
  let doctor: string;
  let slot = 0;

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
  const unwrap = (res: { body: any }) => res.body?.data ?? res.body;
  /** A list body: a bare array, or `{ data: [...] }` (possibly wrapped once more by the envelope). */
  const rowsOf = (res: { body: any }): any[] => {
    const b = unwrap(res);
    return Array.isArray(b) ? b : (b?.data ?? []);
  };
  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);

  const signFor = (userId: string, tenantId: string) =>
    e2e.jwt.signAsync(
      { sub: userId, tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );

  const makeUser = async (tenantId: string, slug: string, label: string) => {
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
    return user;
  };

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

  /** A visit with a server-side fee; one doctor per visit so no overlap constraint hits. */
  const makeVisit = async (
    tenantId: string,
    inBranch: string,
    total: number,
    status = AppointmentStatus.COMPLETED,
  ) => {
    const ds = e2e.dataSource;
    const suffix = randomUUID().slice(0, 8);
    const docUser = await makeUser(tenantId, ROLE.DOCTOR, `d${slot++}`);
    const staff = await ds.getRepository(StaffProfile).save(
      ds.getRepository(StaffProfile).create({
        public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
        tenant: { id: tenantId } as Tenant,
        user: { id: docUser.id } as User,
        is_available_for_booking: true,
      }),
    );
    const customer = await ds.getRepository(Customer).save(
      ds.getRepository(Customer).create({
        tenant: { id: tenantId } as Tenant,
        full_name: `Patient ${suffix}`,
        phone: `+9665${suffix}`,
        email: `p-${suffix}@example.test`,
      }),
    );
    const startAt = new Date(`${TODAY}T10:00:00.000Z`);
    const appt = await ds.getRepository(Appointment).save(
      ds.getRepository(Appointment).create({
        tenant: { id: tenantId } as Tenant,
        branch: { id: inBranch } as Branch,
        customer: { id: customer.id } as Customer,
        staff: { id: staff.id } as StaffProfile,
        start_at: startAt,
        end_at: new Date(startAt.getTime() + 1_800_000),
        status,
        source: AppointmentSource.MANUAL,
        total_amount: total,
        currency: 'SAR',
      }),
    );
    return { id: appt.id, customerId: customer.id };
  };

  /** An invoice for a visit, optionally with a first cash payment. Returns the invoice + payment ids. */
  const invoiceFor = async (
    total: number,
    firstCash?: number,
    inBranch = branchId,
    tenantId = owner.tenantId,
    token = receptionist,
  ) => {
    const v = await makeVisit(tenantId, inBranch, total);
    const body = firstCash
      ? {
          payment:
            firstCash < total
              ? { method: 'card', amount: firstCash.toFixed(2), cardType: 'visa' }
              : {
                  method: 'cash',
                  amount: firstCash.toFixed(2),
                  amountReceived: firstCash.toFixed(2),
                },
        }
      : {};
    const res = await post(
      token,
      `/appointments/${v.id}/checkout`,
      body,
      `inv-${randomUUID()}`,
    ).expect(200);
    const view = unwrap(res);
    return {
      appointmentId: v.id,
      invoiceId: view.invoice.id as string,
      paymentId: (view.payment?.id as string | undefined) ?? null,
    };
  };

  const stored = async (invoiceId: string) => {
    const [row] = await q(
      `SELECT total_amount::numeric AS total, balance_due::numeric AS balance,
              paid_amount::numeric AS paid, payment_status, status
         FROM invoices WHERE id = $1`,
      [invoiceId],
    );
    return {
      total: Number(row.total),
      balance: Number(row.balance),
      paid: Number(row.paid),
      paymentStatus: row.payment_status as string,
      status: row.status as string,
    };
  };

  /** The rule, recomputed from the rows with no help from the code under test. */
  const recomputedBalance = async (invoiceId: string): Promise<number> => {
    const [row] = await q(
      `SELECT i.total_amount::numeric AS total,
              COALESCE((SELECT SUM(p.amount) FROM payments p
                         WHERE p."invoiceId" = i.id AND p.deleted_at IS NULL
                           AND p.status IN ('PAID','PARTIALLY_REFUNDED','REFUNDED')), 0) AS paid,
              COALESCE((SELECT SUM(r.amount) FROM refunds r JOIN payments p ON p.id = r."paymentId"
                         WHERE p."invoiceId" = i.id AND r.status = 'SUCCEEDED'
                           AND (r.invoice_effect IS NULL OR r.invoice_effect = 'CREDIT')), 0) AS credited,
              COALESCE((SELECT SUM(r.amount) FROM refunds r JOIN payments p ON p.id = r."paymentId"
                         WHERE p."invoiceId" = i.id AND r.status = 'SUCCEEDED'
                           AND r.invoice_effect = 'RETURN'), 0) AS returned
         FROM invoices i WHERE i.id = $1`,
      [invoiceId],
    );
    const cents = (v: string) => Math.round(Number(v) * 100);
    return (
      Math.max(
        cents(row.total) -
          cents(row.credited) -
          (cents(row.paid) - cents(row.returned)),
        0,
      ) / 100
    );
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'rc-owner');
    foreign = await createOwnerFixture(e2e, 'rc-foreign');
    scopeOwner = await createOwnerFixture(e2e, 'rc-scope');
    branchId = await makeBranch(owner.tenantId, 'Receivables Branch');
    receptionist = await signFor(
      (await makeUser(owner.tenantId, ROLE.RECEPTIONIST, 'recept')).id,
      owner.tenantId,
    );
    doctor = await signFor(
      (await makeUser(owner.tenantId, ROLE.DOCTOR, 'docu')).id,
      owner.tenantId,
    );
  }, 180_000);

  afterAll(async () => {
    // Tenants holding payments / refunds keep append-only ledger rows (the `transactions`
    // trigger forbids deleting them), so — like the other payment e2e suites — they are
    // left behind; their ids are random per run.
    await cleanupTenant(e2e, foreign.tenantId);
    await e2e.app.close();
  }, 60_000);

  describe('counter payments', () => {
    it('two concurrent payments for the remaining balance → one succeeds, one is refused, balance_due never negative', async () => {
      const inv = await invoiceFor(1000, 400); // 600 still owed
      expect(await stored(inv.invoiceId)).toMatchObject({
        balance: 600,
        paymentStatus: 'PARTIALLY_PAID',
      });

      const results = await Promise.all([
        post(
          receptionist,
          `/invoices/${inv.invoiceId}/payments`,
          { method: 'cash', amount: '600.00', amountReceived: '600.00' },
          `race-a-${randomUUID()}`,
        ),
        post(
          receptionist,
          `/invoices/${inv.invoiceId}/payments`,
          { method: 'card', amount: '600.00', cardType: 'mada' },
          `race-b-${randomUUID()}`,
        ),
      ]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 409]);

      const after = await stored(inv.invoiceId);
      expect(after.balance).toBe(0);
      expect(after.paymentStatus).toBe('PAID');
      expect(after.paid).toBe(1000);
      const [{ n, sum }] = await q(
        `SELECT count(*)::int AS n, COALESCE(SUM(amount),0)::numeric AS sum
           FROM payments WHERE "invoiceId" = $1 AND status = 'PAID'`,
        [inv.invoiceId],
      );
      expect(n).toBe(2); // the first 400 and exactly ONE of the two 600s
      expect(Number(sum)).toBe(1000);
      expect(await recomputedBalance(inv.invoiceId)).toBe(0);
    });

    it('a burst of payments, each within the balance, can never overshoot it', async () => {
      const inv = await invoiceFor(500); // nothing paid, 500 owed
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          post(
            receptionist,
            `/invoices/${inv.invoiceId}/payments`,
            { method: 'card', amount: '200.00', cardType: 'mada' },
            `burst-${i}-${randomUUID()}`,
          ),
        ),
      );
      const ok = results.filter((r) => r.status === 200).length;
      expect(ok).toBe(2); // 2 × 200 fit in 500; a third would overshoot
      expect(
        results
          .filter((r) => r.status !== 200)
          .every((r) => r.status === 409 || r.status === 422),
      ).toBe(true);
      const after = await stored(inv.invoiceId);
      expect(after.balance).toBe(100);
      expect(after.balance).toBeGreaterThanOrEqual(0);
      expect(await recomputedBalance(inv.invoiceId)).toBe(after.balance);
    });

    it('a replayed counter payment (same Idempotency-Key) creates nothing and changes nothing', async () => {
      const inv = await invoiceFor(300, 100);
      const key = `replay-${randomUUID()}`;
      const body = { method: 'card', amount: '50.00', cardType: 'mada' };
      const first = await post(
        receptionist,
        `/invoices/${inv.invoiceId}/payments`,
        body,
        key,
      ).expect(200);
      const before = await stored(inv.invoiceId);
      const second = await post(
        receptionist,
        `/invoices/${inv.invoiceId}/payments`,
        body,
        key,
      ).expect(200);
      expect(unwrap(second).payment.id).toBe(unwrap(first).payment.id);
      expect(unwrap(second).payment.replay).toBe(true);
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM payments WHERE "invoiceId" = $1`,
        [inv.invoiceId],
      );
      expect(n).toBe(2); // the first 100 and the one 50
      expect(await stored(inv.invoiceId)).toEqual(before);
    });

    it('a refund racing a counter payment leaves balance_due equal to the rule, in whichever order they commit', async () => {
      for (let round = 0; round < 3; round++) {
        const inv = await invoiceFor(1000, 400);
        const [refundTarget] = await q(
          `SELECT id FROM payments WHERE "invoiceId" = $1 AND status = 'PAID' ORDER BY created_at LIMIT 1`,
          [inv.invoiceId],
        );
        const [received] = await q(
          `SELECT "accountId" FROM treasury_movements WHERE source_key = $1`,
          [`payment:${refundTarget.id}:collect`],
        );

        const [refund, payment] = await Promise.all([
          post(owner.token, '/refunds', {
            paymentId: refundTarget.id,
            amount: 100,
            treasuryAccountId: received.accountId,
            idempotencyKey: `rf-${randomUUID()}`,
          }),
          post(
            receptionist,
            `/invoices/${inv.invoiceId}/payments`,
            { method: 'card', amount: '600.00', cardType: 'mada' },
            `rr-${randomUUID()}`,
          ),
        ]);
        // Both fit whichever commits first: 100 of the 400 is refundable, and 600 fits the
        // 600 still owed (refund first → 700 owed; payment first → fully paid).
        expect(refund.status).toBe(201);
        expect(payment.status).toBe(200);

        const [r] = await q(
          `SELECT invoice_effect, completed_at FROM refunds WHERE "paymentId" = $1`,
          [refundTarget.id],
        );
        expect(r.completed_at).not.toBeNull();
        const after = await stored(inv.invoiceId);
        expect(after.balance).toBeGreaterThanOrEqual(0);
        expect(after.balance).toBe(await recomputedBalance(inv.invoiceId));
        // The classification decides what stays owed: a refund that landed on a fully-paid
        // invoice is a CREDIT (nothing reopens); one that landed before the rest was paid is
        // a RETURN (the 100 is owed again).
        expect(after.balance).toBe(r.invoice_effect === 'CREDIT' ? 0 : 100);
      }
    });
  });

  describe('void invoice', () => {
    it('voids an unpaid invoice with a reason; a replay with the same key is the same result', async () => {
      const inv = await invoiceFor(250);
      const key = `void-${randomUUID()}`;
      const first = await post(
        owner.token,
        `/invoices/${inv.invoiceId}/void`,
        { reason: 'Entered twice' },
        key,
      ).expect(200);
      const again = await post(
        owner.token,
        `/invoices/${inv.invoiceId}/void`,
        { reason: 'Entered twice' },
        key,
      ).expect(200);
      expect(unwrap(again).status ?? unwrap(again).invoice?.status).toBe(
        unwrap(first).status ?? unwrap(first).invoice?.status,
      );
      const [row] = await q(
        `SELECT status, balance_due::numeric AS balance, void_reason, voided_by_user_id
           FROM invoices WHERE id = $1`,
        [inv.invoiceId],
      );
      expect(row.status).toBe('VOID');
      expect(Number(row.balance)).toBe(0);
      expect(row.void_reason).toBe('Entered twice');
      expect(row.voided_by_user_id).not.toBeNull();
      // exactly one transition was recorded for the two requests
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM finance_state_transitions
          WHERE entity_id = $1 AND to_status = 'VOID'`,
        [inv.invoiceId],
      );
      expect(n).toBe(1);
    });

    it('the same key with a different reason → 409, and the first void stands', async () => {
      const inv = await invoiceFor(150);
      const key = `void-reuse-${randomUUID()}`;
      await post(
        owner.token,
        `/invoices/${inv.invoiceId}/void`,
        { reason: 'Wrong patient' },
        key,
      ).expect(200);
      await post(
        owner.token,
        `/invoices/${inv.invoiceId}/void`,
        { reason: 'A different reason' },
        key,
      ).expect(409);
      const [row] = await q(`SELECT void_reason FROM invoices WHERE id = $1`, [
        inv.invoiceId,
      ]);
      expect(row.void_reason).toBe('Wrong patient');
    });

    it('two concurrent voids (different keys) → one wins, the other is refused, the invoice is voided once', async () => {
      const inv = await invoiceFor(120);
      const results = await Promise.all(
        [1, 2].map((i) =>
          post(
            owner.token,
            `/invoices/${inv.invoiceId}/void`,
            { reason: `Duplicate ${i}` },
            `void-race-${i}-${randomUUID()}`,
          ),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await stored(inv.invoiceId)).status).toBe('VOID');
    });

    it('an invoice with a captured payment cannot be voided (409), and nothing changes', async () => {
      const inv = await invoiceFor(400, 100);
      const before = await stored(inv.invoiceId);
      await post(
        owner.token,
        `/invoices/${inv.invoiceId}/void`,
        { reason: 'Mistake' },
        `void-paid-${randomUUID()}`,
      ).expect(409);
      expect(await stored(inv.invoiceId)).toEqual(before);
    });

    it('a void racing a counter payment never leaves a voided invoice holding money', async () => {
      const inv = await invoiceFor(300);
      const [voided, paid] = await Promise.all([
        post(
          owner.token,
          `/invoices/${inv.invoiceId}/void`,
          { reason: 'Cancelled by patient' },
          `vr-${randomUUID()}`,
        ),
        post(
          receptionist,
          `/invoices/${inv.invoiceId}/payments`,
          { method: 'cash', amount: '300.00', amountReceived: '300.00' },
          `vp-${randomUUID()}`,
        ),
      ]);
      const after = await stored(inv.invoiceId);
      if (voided.status === 200) {
        expect(paid.status).not.toBe(200);
        expect(after.status).toBe('VOID');
        expect(after.balance).toBe(0);
        const [{ n }] = await q(
          `SELECT count(*)::int AS n FROM payments WHERE "invoiceId" = $1 AND status = 'PAID'`,
          [inv.invoiceId],
        );
        expect(n).toBe(0);
      } else {
        expect(voided.status).toBe(409);
        expect(paid.status).toBe(200);
        expect(after.status).not.toBe('VOID');
        expect(after.balance).toBe(0);
      }
    });

    it('requires an Idempotency-Key (400), a reason of at least 3 characters (422) and invoices.manage (403)', async () => {
      const inv = await invoiceFor(90);
      await post(owner.token, `/invoices/${inv.invoiceId}/void`, {
        reason: 'No key sent',
      }).expect(400);
      await post(
        owner.token,
        `/invoices/${inv.invoiceId}/void`,
        { reason: 'ab' },
        `short-${randomUUID()}`,
      ).expect(422); // REASON_REQUIRED: a domain rule, like an over-balance payment
      await post(
        doctor,
        `/invoices/${inv.invoiceId}/void`,
        { reason: 'Not allowed' },
        `doc-${randomUUID()}`,
      ).expect(403);
      await post(
        '',
        `/invoices/${inv.invoiceId}/void`,
        { reason: 'Anonymous' },
        `anon-${randomUUID()}`,
      ).expect(401);
      expect((await stored(inv.invoiceId)).status).not.toBe('VOID');
    });

    it("another clinic's invoice → 404 (existence is not leaked)", async () => {
      const inv = await invoiceFor(75);
      await post(
        foreign.token,
        `/invoices/${inv.invoiceId}/void`,
        { reason: 'Not mine' },
        `foreign-${randomUUID()}`,
      ).expect(404);
      expect((await stored(inv.invoiceId)).status).not.toBe('VOID');
    });
  });

  describe('branch scope of the new routes', () => {
    let b1 = '';
    let b2 = '';
    let restricted: { userId: string; token: string };
    let inB1: { invoiceId: string };
    let inB2: { invoiceId: string };
    let visitB1: { id: string };
    let visitB2: { id: string };

    beforeAll(async () => {
      b1 = await makeBranch(scopeOwner.tenantId, 'Scope B1');
      b2 = await makeBranch(scopeOwner.tenantId, 'Scope B2');
      restricted = await createLimitedActor(
        e2e,
        scopeOwner.tenantId,
        [
          PERMISSION.INVOICES_READ,
          PERMISSION.INVOICES_MANAGE,
          PERMISSION.FINANCE_ANALYTICS_READ,
          PERMISSION.BRANCHES_UPDATE_OWN,
        ],
        'rc-restricted',
      );
      await e2e.dataSource.getRepository(BranchUser).save({
        tenant: { id: scopeOwner.tenantId } as Tenant,
        branch: { id: b1 } as Branch,
        user: { id: restricted.userId } as User,
      });
      inB1 = await invoiceFor(
        300,
        undefined,
        b1,
        scopeOwner.tenantId,
        scopeOwner.token,
      );
      inB2 = await invoiceFor(
        700,
        undefined,
        b2,
        scopeOwner.tenantId,
        scopeOwner.token,
      );
      visitB1 = await makeVisit(scopeOwner.tenantId, b1, 111);
      visitB2 = await makeVisit(scopeOwner.tenantId, b2, 222);
    }, 120_000);

    it('receivables: the clinic-wide caller sees both branches, the restricted one only their own', async () => {
      const wide = unwrap(
        await get(scopeOwner.token, '/analytics/finance/receivables').expect(
          200,
        ),
      );
      const mine = unwrap(
        await get(restricted.token, '/analytics/finance/receivables').expect(
          200,
        ),
      );
      expect(wide.total).toBe(1000);
      expect(mine.total).toBe(300);
      const sum = (r: { buckets: { amount: number }[] }) =>
        r.buckets.reduce((s, b) => s + b.amount, 0);
      expect(sum(wide)).toBe(wide.total);
      expect(sum(mine)).toBe(mine.total);
    });

    it('uninvoiced visits: the restricted caller sees only their branch; the other branch is not leaked', async () => {
      const ids = async (tok: string) =>
        rowsOf(await get(tok, '/invoices/uninvoiced-visits').expect(200)).map(
          (r: { appointmentId: string }) => r.appointmentId,
        );
      const wide = await ids(scopeOwner.token);
      const mine = await ids(restricted.token);
      expect(wide).toEqual(expect.arrayContaining([visitB1.id, visitB2.id]));
      expect(mine).toContain(visitB1.id);
      expect(mine).not.toContain(visitB2.id);
    });

    it("void: the restricted caller may void their branch's invoice and gets 404 (not 403) for another branch's", async () => {
      await post(
        restricted.token,
        `/invoices/${inB2.invoiceId}/void`,
        { reason: 'Not my branch' },
        `scope-${randomUUID()}`,
      ).expect(404);
      expect((await stored(inB2.invoiceId)).status).not.toBe('VOID');
      await post(
        restricted.token,
        `/invoices/${inB1.invoiceId}/void`,
        { reason: 'My branch' },
        `scope-${randomUUID()}`,
      ).expect(200);
      expect((await stored(inB1.invoiceId)).status).toBe('VOID');
    });

    it('a restricted caller assigned to no branch sees nothing (fail closed)', async () => {
      const none = await createLimitedActor(
        e2e,
        scopeOwner.tenantId,
        [PERMISSION.INVOICES_READ, PERMISSION.BRANCHES_UPDATE_OWN],
        'rc-none',
      );
      const rows = rowsOf(
        await get(none.token, '/invoices/uninvoiced-visits').expect(200),
      );
      expect(rows).toEqual([]);
    });
  });
});
