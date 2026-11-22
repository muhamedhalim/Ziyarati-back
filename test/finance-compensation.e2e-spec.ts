/**
 * Spec 018, US3 (tasks T107, T093–T101) — doctor compensation over HTTP against real
 * PostgreSQL (the real `AppModule`, guards, row locks): the role × route matrix (S9),
 * idempotency and `KEY_REUSED`, agreement versions (OD-8), earning when a visit is completed
 * through the API (S6.1, S6.7), payouts (S6.5: the Manager requests, only the Owner executes;
 * two concurrent executions), self-approval (OD-16), the doctor's own statement (S6.6),
 * the Financial tab's compensation figures with OD-13 visibility, and tenant isolation.
 *
 * Needs the e2e Postgres / Redis (see the other `finance-*.e2e-spec.ts`).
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

import { Appointment } from '../src/entities/Calendar&Appointments/Appointment';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Customer } from '../src/entities/CRM/Customer';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { User } from '../src/entities/Auth&RBAC/User';
import { AppointmentSource, AppointmentStatus } from '../src/entities/enums';
import { ROLE } from '../src/rbac/rbac.constants';
import { ensureCashBox } from '../src/modules/treasury/treasury-accounts';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);
const FUTURE = '2027-06-01';

describe('Doctor compensation — HTTP e2e (spec 018 T107)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchId: string;
  let serviceId: string;
  let manager: string;
  let branchManager: string;
  let receptionist: string;
  let nurse: string;
  let doctor: { staffId: string; userId: string; token: string };
  let cashBoxId: string;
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
  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);
  const k = () => `k-${randomUUID()}`;
  const codeOf = (res: request.Response) =>
    res.body.code ?? res.body.error?.code;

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

  const makeDoctor = async (tenantId: string, label: string) => {
    const user = await makeUser(tenantId, ROLE.DOCTOR, label);
    const staff = await e2e.dataSource.getRepository(StaffProfile).save(
      e2e.dataSource.getRepository(StaffProfile).create({
        public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
        tenant: { id: tenantId } as Tenant,
        user: { id: user.id } as User,
        title: label,
        is_available_for_booking: true,
      }),
    );
    return {
      staffId: staff.id,
      userId: user.id,
      token: await signFor(user.id, tenantId),
    };
  };

  /** A CONFIRMED visit with one service line, ready to be completed through the API. */
  const makeVisit = async (staffId: string, total: number, lines = 1) => {
    const ds = e2e.dataSource;
    const suffix = randomUUID().slice(0, 8);
    const customer = await ds.getRepository(Customer).save(
      ds.getRepository(Customer).create({
        tenant: { id: owner.tenantId } as Tenant,
        full_name: `Patient ${suffix}`,
        phone: `+9665${suffix}`,
        email: `p-${suffix}@example.test`,
      }),
    );
    const startAt = new Date(Date.UTC(2030, 0, 1 + slot++, 10, 0, 0));
    const appt = await ds.getRepository(Appointment).save(
      ds.getRepository(Appointment).create({
        tenant: { id: owner.tenantId } as Tenant,
        branch: { id: branchId } as Branch,
        customer: { id: customer.id } as Customer,
        staff: { id: staffId } as StaffProfile,
        start_at: startAt,
        end_at: new Date(startAt.getTime() + 1_800_000),
        status: AppointmentStatus.CONFIRMED,
        source: AppointmentSource.MANUAL,
        total_amount: total,
        currency: 'SAR',
      }),
    );
    for (let i = 0; i < lines; i++) {
      await q(
        `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId", price, duration_minutes)
         VALUES ($1,$2,$3,$4,30)`,
        [owner.tenantId, appt.id, serviceId, total / lines],
      );
    }
    return appt.id as string;
  };

  const agreement = (staffId: string, over: Record<string, unknown> = {}) => ({
    staffId,
    effectiveFrom: FUTURE,
    terms: [{ scope: 'DEFAULT', kind: 'PERCENT', value: '30' }],
    reason: 'e2e agreement',
    ...over,
  });

  const adjust = (staffId: string, amount: string, tok = owner.token) =>
    post(
      tok,
      '/compensation/adjustments',
      { staffId, amount, reason: 'e2e seed' },
      k(),
    );

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'comp-owner');
    foreign = await createOwnerFixture(e2e, 'comp-foreign');
    branchId = (
      await e2e.dataSource.getRepository(Branch).save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: owner.tenantId } as Tenant,
          name: 'Comp Branch',
          timezone: 'UTC',
          is_active: true,
        }),
      )
    ).id;
    const [svc] = await q(
      `INSERT INTO services ("tenantId", name, public_slug, duration_minutes, base_price, is_active)
       VALUES ($1,'Comp consult',$2,30,300,true) RETURNING id`,
      [owner.tenantId, `comp-${randomUUID().slice(0, 8)}`],
    );
    serviceId = svc.id;
    // Both capabilities track from before every date used here.
    await get(owner.token, '/finance/settings').expect(200);
    await q(
      `UPDATE tenant_finance_settings SET treasury_tracking_started_at = '2020-01-01T00:00:00Z',
              compensation_tracking_started_at = '2020-01-01T00:00:00Z' WHERE "tenantId" = $1`,
      [owner.tenantId],
    );
    manager = await signFor(
      (await makeUser(owner.tenantId, ROLE.MANAGER, 'mgr')).id,
      owner.tenantId,
    );
    receptionist = await signFor(
      (await makeUser(owner.tenantId, ROLE.RECEPTIONIST, 'rec')).id,
      owner.tenantId,
    );
    nurse = await signFor(
      (await makeUser(owner.tenantId, ROLE.NURSE, 'nur')).id,
      owner.tenantId,
    );
    const bm = await makeUser(owner.tenantId, ROLE.BRANCH_MANAGER, 'bm');
    await e2e.dataSource.getRepository(BranchUser).save({
      tenant: { id: owner.tenantId } as Tenant,
      branch: { id: branchId } as Branch,
      user: { id: bm.id } as User,
    });
    branchManager = await signFor(bm.id, owner.tenantId);
    doctor = await makeDoctor(owner.tenantId, 'Doc');
    cashBoxId = (
      await e2e.dataSource.transaction((m) =>
        ensureCashBox(m, owner.tenantId, branchId, 'SAR'),
      )
    ).id;
  }, 240_000);

  afterAll(async () => {
    // The owner tenant holds append-only ledger rows (their triggers forbid deleting them), so — like the
    // other finance e2e suites — it is not torn down; its ids are random per run.
    await cleanupTenant(e2e, foreign.tenantId);
    await e2e.app.close();
  });

  // ───────────────────────── who may do what (S9) ───────────────────────── //

  describe('role × route matrix', () => {
    it('anonymous → 401 on every compensation route', async () => {
      for (const [m, url] of [
        ['get', '/compensation/agreements'],
        ['get', '/compensation/balances'],
        ['get', `/compensation/statements/${doctor.staffId}`],
        ['get', '/compensation/payouts'],
        ['get', '/staff/me/compensation/statement'],
        ['post', '/compensation/payouts'],
      ] as const) {
        await http()[m](`${API}${url}`).expect(401);
      }
    });

    it('Receptionist, Nurse and Branch manager hold no compensation permission → 403 everywhere', async () => {
      for (const tok of [receptionist, nurse, branchManager]) {
        await get(tok, '/compensation/agreements').expect(403);
        await get(tok, '/compensation/balances').expect(403);
        await get(tok, `/compensation/statements/${doctor.staffId}`).expect(
          403,
        );
        await get(tok, '/compensation/payouts').expect(403);
        await post(
          tok,
          '/compensation/agreements',
          agreement(doctor.staffId),
          k(),
        ).expect(403);
        await post(
          tok,
          '/compensation/adjustments',
          { staffId: doctor.staffId, amount: '1', reason: 'nope' },
          k(),
        ).expect(403);
        await post(
          tok,
          '/compensation/payouts',
          {
            staffId: doctor.staffId,
            amount: '1',
            treasuryAccountId: cashBoxId,
          },
          k(),
        ).expect(403);
        await post(
          tok,
          '/compensation/opening-balances',
          { staffId: doctor.staffId, amount: '1' },
          k(),
        ).expect(403);
        await get(tok, '/staff/me/compensation/statement').expect(403);
      }
    });

    it('the Manager reads, manages agreements and adjustments and requests a payout — but cannot execute, reject or set an opening balance', async () => {
      await get(manager, '/compensation/agreements').expect(200);
      await get(manager, '/compensation/balances').expect(200);
      await get(manager, `/compensation/statements/${doctor.staffId}`).expect(
        200,
      );
      await get(manager, '/compensation/payouts').expect(200);
      const fakeId = randomUUID();
      await post(
        manager,
        `/compensation/payouts/${fakeId}/execute`,
        {},
        k(),
      ).expect(403);
      await post(
        manager,
        `/compensation/payouts/${fakeId}/reject`,
        { reason: 'no' },
        k(),
      ).expect(403);
      await post(
        manager,
        '/compensation/opening-balances',
        { staffId: doctor.staffId, amount: '5' },
        k(),
      ).expect(403);
    });

    it('the Doctor reads only their OWN statement and payouts; clinic routes are 403 (S6.6)', async () => {
      await get(doctor.token, '/staff/me/compensation/statement').expect(200);
      await get(doctor.token, '/staff/me/compensation/payouts').expect(200);
      await get(doctor.token, '/compensation/balances').expect(403);
      await get(
        doctor.token,
        `/compensation/statements/${doctor.staffId}`,
      ).expect(403);
      await post(
        doctor.token,
        '/compensation/adjustments',
        { staffId: doctor.staffId, amount: '1', reason: 'self' },
        k(),
      ).expect(403);
      // The Owner holds no staff profile and no `compensation.read_own`: it is the doctor's own view only.
      await get(owner.token, '/staff/me/compensation/statement').expect(403);
    });

    it('every money write needs the Idempotency-Key header (400) and rejects unknown fields (400)', async () => {
      await post(
        owner.token,
        '/compensation/agreements',
        agreement(doctor.staffId, { effectiveFrom: '2027-07-01' }),
      ).expect(400);
      await post(owner.token, '/compensation/adjustments', {
        staffId: doctor.staffId,
        amount: '5',
        reason: 'no key',
      }).expect(400);
      await post(manager, '/compensation/payouts', {
        staffId: doctor.staffId,
        amount: '5',
        treasuryAccountId: cashBoxId,
      }).expect(400);
      await post(
        owner.token,
        `/compensation/payouts/${randomUUID()}/execute`,
        {},
      ).expect(400);
      await post(
        owner.token,
        '/compensation/adjustments',
        {
          staffId: doctor.staffId,
          amount: '5',
          reason: 'x1',
          tenantId: randomUUID(),
        },
        k(),
      ).expect(400);
      await post(
        owner.token,
        '/compensation/adjustments',
        { staffId: doctor.staffId, amount: '5.123', reason: 'three places' },
        k(),
      ).expect(400);
    });
  });

  // ───────────────────────── agreement versions (OD-8) ───────────────────── //

  describe('agreement versions', () => {
    it('a past start date is 422; a future version is created, replays on the same key and lists as not current', async () => {
      const dto = agreement(doctor.staffId);
      const past = await post(
        owner.token,
        '/compensation/agreements',
        { ...dto, effectiveFrom: '2020-01-01' },
        k(),
      );
      expect(past.status).toBe(422);

      const key = k();
      const created = await post(
        owner.token,
        '/compensation/agreements',
        dto,
        key,
      ).expect(200);
      expect(created.body.replay).toBe(false);
      expect(created.body.source).toBe('MANUAL');
      const again = await post(
        owner.token,
        '/compensation/agreements',
        dto,
        key,
      ).expect(200);
      expect(again.body.replay).toBe(true);
      expect(again.body.id).toBe(created.body.id);
      // The same date with a different payload is refused, never overwritten.
      const clash = await post(
        owner.token,
        '/compensation/agreements',
        agreement(doctor.staffId, {
          terms: [{ scope: 'DEFAULT', kind: 'PERCENT', value: '45' }],
        }),
        k(),
      );
      expect(clash.status).toBe(409);
      expect(codeOf(clash)).toBe('INVALID_STATE');

      const list = await get(
        manager,
        `/compensation/agreements?staffId=${doctor.staffId}`,
      ).expect(200);
      expect(list.body.data.map((a: { id: string }) => a.id)).toContain(
        created.body.id,
      );
      expect(
        list.body.data.find((a: { id: string }) => a.id === created.body.id)
          .current,
      ).toBe(false);
    });

    it('a percentage above 100, two default terms and a doctor of another clinic are refused', async () => {
      const bad = (over: Record<string, unknown>) =>
        post(
          owner.token,
          '/compensation/agreements',
          agreement(doctor.staffId, { effectiveFrom: '2027-08-01', ...over }),
          k(),
        );
      expect(
        (
          await bad({
            terms: [{ scope: 'DEFAULT', kind: 'PERCENT', value: '100.5' }],
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await bad({
            terms: [
              { scope: 'DEFAULT', kind: 'PERCENT', value: '10' },
              { scope: 'DEFAULT', kind: 'FIXED_PER_LINE', value: '5' },
            ],
          })
        ).status,
      ).toBe(422);
      const otherDoctor = await makeDoctor(foreign.tenantId, 'ForeignDoc');
      expect((await bad({ staffId: otherDoctor.staffId })).status).toBe(404);
    });
  });

  // ───────────── earning when a visit is completed through the API ───────── //

  describe('earning at completion (S6.1, S6.7)', () => {
    it("completing a visit records the doctor's entries once; the statement, balance and Financial tab agree", async () => {
      const dr = await makeDoctor(owner.tenantId, 'Earner');
      // Effective today: the version in force at completion.
      await post(
        owner.token,
        '/compensation/agreements',
        agreement(dr.staffId, {
          effectiveFrom: TODAY,
          terms: [
            { scope: 'DEFAULT', kind: 'PERCENT', value: '30' },
            {
              scope: 'SERVICE',
              serviceId,
              kind: 'FIXED_PER_LINE',
              value: '100',
            },
          ],
        }),
        k(),
      ).expect(200);
      const visit = await makeVisit(dr.staffId, 500, 2);

      await post(owner.token, `/appointments/${visit}/status`, {
        status: 'COMPLETED',
      }).expect(200);
      const rows = await q(
        `SELECT kind, amount FROM compensation_entries WHERE "appointmentId" = $1 ORDER BY amount`,
        [visit],
      );
      // Two lines of 250, both on the service with the fixed rule: 100 + 100.
      expect(rows.map((r: { amount: string }) => Number(r.amount))).toEqual([
        100, 100,
      ]);
      expect(rows.every((r: { kind: string }) => r.kind === 'EARNED')).toBe(
        true,
      );

      const st = await get(
        owner.token,
        `/compensation/statements/${dr.staffId}`,
      ).expect(200);
      expect(st.body.totals.earned).toBe(200);
      expect(st.body.closing).toBe(200);
      expect(st.body.tracked).toBe(true);
      const bal = await get(manager, '/compensation/balances').expect(200);
      expect(
        bal.body.data.find((r: { staffId: string }) => r.staffId === dr.staffId)
          .pending,
      ).toBe(200);

      // The doctor sees their OWN statement.
      const own = await get(
        dr.token,
        '/staff/me/compensation/statement',
      ).expect(200);
      expect(own.body.staff.id).toBe(dr.staffId);
      expect(own.body.totals.earned).toBe(200);

      // The Financial tab composes the same ledger: the clinic total includes it (OD-13: owner sees per doctor).
      const sum = await get(
        owner.token,
        `/analytics/finance/summary?from=${TODAY}&to=${TODAY}`,
      ).expect(200);
      expect(sum.body.metrics.doctorCompensation).toBeGreaterThanOrEqual(200);
      expect(sum.body.restricted).toEqual([]);
      const brk = await get(
        owner.token,
        `/analytics/finance/breakdown?from=${TODAY}&to=${TODAY}&dimension=doctor`,
      ).expect(200);
      expect(
        brk.body.rows.find((r: { key: string }) => r.key === dr.staffId)
          .doctorCompensation,
      ).toBe(200);
    });

    it('a zero-price visit earns its fixed term per line and a repeated completion adds nothing (S6.7)', async () => {
      const dr = await makeDoctor(owner.tenantId, 'ZeroEarner');
      await post(
        owner.token,
        '/compensation/agreements',
        agreement(dr.staffId, {
          effectiveFrom: TODAY,
          terms: [
            {
              scope: 'SERVICE',
              serviceId,
              kind: 'FIXED_PER_LINE',
              value: '40',
            },
          ],
        }),
        k(),
      ).expect(200);
      const visit = await makeVisit(dr.staffId, 0, 2);
      await post(owner.token, `/appointments/${visit}/status`, {
        status: 'COMPLETED',
      }).expect(200);
      expect(
        await q(
          `SELECT amount FROM compensation_entries WHERE "appointmentId" = $1`,
          [visit],
        ),
      ).toHaveLength(2);
      // Already completed: the status route refuses, and nothing more is written.
      const second = await post(owner.token, `/appointments/${visit}/status`, {
        status: 'COMPLETED',
      });
      expect([400, 409]).toContain(second.status);
      expect(
        await q(
          `SELECT amount FROM compensation_entries WHERE "appointmentId" = $1`,
          [visit],
        ),
      ).toHaveLength(2);
    });

    it('OD-13: a branch manager gets the totals but no per-doctor compensation (restricted)', async () => {
      const sum = await get(
        branchManager,
        `/analytics/finance/summary?from=${TODAY}&to=${TODAY}`,
      ).expect(200);
      expect(sum.body.restricted).toEqual(['perDoctorCompensation']);
      expect(typeof sum.body.metrics.doctorCompensation).toBe('number');
      expect(sum.body.metrics.operatingProfit).not.toBeNull();
      const brk = await get(
        branchManager,
        `/analytics/finance/breakdown?from=${TODAY}&to=${TODAY}&dimension=doctor`,
      ).expect(200);
      expect(brk.body.restricted).toEqual(['perDoctorCompensation']);
      for (const r of brk.body.rows) expect(r.doctorCompensation).toBeNull();
      expect(typeof brk.body.total.doctorCompensation).toBe('number');
    });
  });

  // ─────────────────────────── adjustments and openings ──────────────────── //

  describe('adjustments and opening balances', () => {
    it('an adjustment needs a reason, replays on the same key and conflicts on a changed payload', async () => {
      const dr = await makeDoctor(owner.tenantId, 'Adj');
      const key = k();
      const body = {
        staffId: dr.staffId,
        amount: '75.50',
        reason: 'Bonus for November',
      };
      const first = await post(
        manager,
        '/compensation/adjustments',
        body,
        key,
      ).expect(200);
      expect(first.body).toMatchObject({
        kind: 'ADJUSTMENT',
        amount: 75.5,
        replay: false,
      });
      expect(
        (
          await post(manager, '/compensation/adjustments', body, key).expect(
            200,
          )
        ).body.replay,
      ).toBe(true);
      const reused = await post(
        manager,
        '/compensation/adjustments',
        { ...body, amount: '80.00' },
        key,
      );
      expect(reused.status).toBe(409);
      expect(codeOf(reused)).toBe('KEY_REUSED');
      const short = await post(
        manager,
        '/compensation/adjustments',
        { ...body, reason: 'x' },
        k(),
      );
      expect([400, 422]).toContain(short.status);
    });

    it('a doctor opening balance is Owner-only, once per doctor (409 OPENING_BALANCE_EXISTS)', async () => {
      const dr = await makeDoctor(owner.tenantId, 'Open');
      await post(
        owner.token,
        '/compensation/opening-balances',
        { staffId: dr.staffId, amount: '600.00' },
        k(),
      ).expect(200);
      const second = await post(
        owner.token,
        '/compensation/opening-balances',
        { staffId: dr.staffId, amount: '700.00' },
        k(),
      );
      expect(second.status).toBe(409);
      expect(codeOf(second)).toBe('OPENING_BALANCE_EXISTS');
      const bal = await get(owner.token, '/compensation/balances').expect(200);
      expect(
        bal.body.data.find((r: { staffId: string }) => r.staffId === dr.staffId)
          .pending,
      ).toBe(600);
    });
  });

  // ────────────────────────────────── payouts ─────────────────────────────── //

  describe('payouts (S6.5, OD-16)', () => {
    it('the Manager requests, the Owner executes: a movement leaves the cash box, a replay adds nothing', async () => {
      const dr = await makeDoctor(owner.tenantId, 'Payee');
      await adjust(dr.staffId, '1500.00').expect(200);
      const req = await post(
        manager,
        '/compensation/payouts',
        {
          staffId: dr.staffId,
          amount: '1000.00',
          treasuryAccountId: cashBoxId,
        },
        k(),
      ).expect(200);
      expect(req.body.status).toBe('REQUESTED');
      // A request reserves nothing.
      const before = await get(owner.token, '/compensation/balances').expect(
        200,
      );
      expect(
        before.body.data.find(
          (r: { staffId: string }) => r.staffId === dr.staffId,
        ).pending,
      ).toBe(1500);

      const done = await post(
        owner.token,
        `/compensation/payouts/${req.body.id}/execute`,
        {},
        k(),
      ).expect(200);
      expect(done.body).toMatchObject({
        status: 'EXECUTED',
        replay: false,
        selfApproved: false,
      });
      const replay = await post(
        owner.token,
        `/compensation/payouts/${req.body.id}/execute`,
        {},
        k(),
      ).expect(200);
      expect(replay.body.replay).toBe(true);
      const [{ c }] = await q(
        `SELECT count(*)::int AS c FROM treasury_movements WHERE "tenantId" = $1 AND source_type = 'compensation_payout' AND source_id = $2`,
        [owner.tenantId, req.body.id],
      );
      expect(c).toBe(1);
      const after = await get(owner.token, '/compensation/balances').expect(
        200,
      );
      expect(
        after.body.data.find(
          (r: { staffId: string }) => r.staffId === dr.staffId,
        ).pending,
      ).toBe(500);

      // The doctor's own payout history shows it.
      const mine = await get(dr.token, '/staff/me/compensation/payouts').expect(
        200,
      );
      expect(mine.body.data.map((p: { status: string }) => p.status)).toEqual([
        'EXECUTED',
      ]);
      // The list view, filtered.
      const list = await get(
        manager,
        `/compensation/payouts?staffId=${dr.staffId}&status=EXECUTED`,
      ).expect(200);
      expect(list.body.total).toBe(1);
    });

    it('S6.5: two concurrent executions of 1,000 against a pending balance of 1,500 → one 200, one 409 INSUFFICIENT_BALANCE', async () => {
      const dr = await makeDoctor(owner.tenantId, 'Race');
      await adjust(dr.staffId, '1500.00').expect(200);
      const a = await post(
        manager,
        '/compensation/payouts',
        {
          staffId: dr.staffId,
          amount: '1000.00',
          treasuryAccountId: cashBoxId,
        },
        k(),
      ).expect(200);
      const b = await post(
        manager,
        '/compensation/payouts',
        {
          staffId: dr.staffId,
          amount: '1000.00',
          treasuryAccountId: cashBoxId,
        },
        k(),
      ).expect(200);
      const [ra, rb] = await Promise.all([
        post(
          owner.token,
          `/compensation/payouts/${a.body.id}/execute`,
          {},
          k(),
        ),
        post(
          owner.token,
          `/compensation/payouts/${b.body.id}/execute`,
          {},
          k(),
        ),
      ]);
      expect([ra.status, rb.status].sort()).toEqual([200, 409]);
      const failed = ra.status === 409 ? ra : rb;
      expect(codeOf(failed)).toBe('INSUFFICIENT_BALANCE');
      const bal = await get(owner.token, '/compensation/balances').expect(200);
      expect(
        bal.body.data.find((r: { staffId: string }) => r.staffId === dr.staffId)
          .pending,
      ).toBe(500);
    });

    it('a rejection needs a reason, writes no movement and is final; an advance needs a note', async () => {
      const dr = await makeDoctor(owner.tenantId, 'Reject');
      await adjust(dr.staffId, '100.00').expect(200);
      const req = await post(
        manager,
        '/compensation/payouts',
        { staffId: dr.staffId, amount: '50.00', treasuryAccountId: cashBoxId },
        k(),
      ).expect(200);
      expect(
        (
          await post(
            owner.token,
            `/compensation/payouts/${req.body.id}/reject`,
            {},
            k(),
          )
        ).status,
      ).toBeGreaterThanOrEqual(400);
      const rej = await post(
        owner.token,
        `/compensation/payouts/${req.body.id}/reject`,
        { reason: 'Wrong doctor' },
        k(),
      ).expect(200);
      expect(rej.body.status).toBe('REJECTED');
      const exec = await post(
        owner.token,
        `/compensation/payouts/${req.body.id}/execute`,
        {},
        k(),
      );
      expect(exec.status).toBe(409);
      expect(codeOf(exec)).toBe('INVALID_STATE');
      const [{ c }] = await q(
        `SELECT count(*)::int AS c FROM treasury_movements WHERE source_id = $1`,
        [req.body.id],
      );
      expect(c).toBe(0);

      const noNote = await post(
        manager,
        '/compensation/payouts',
        {
          staffId: dr.staffId,
          amount: '500.00',
          treasuryAccountId: cashBoxId,
          isAdvance: true,
        },
        k(),
      );
      expect(noNote.status).toBe(422);
      expect(codeOf(noNote)).toBe('REASON_REQUIRED');
    });

    it('OD-16: the sole Owner executes their own request (flagged); once a second Owner exists it is a 403 SELF_APPROVAL_NOT_ALLOWED', async () => {
      const dr = await makeDoctor(owner.tenantId, 'SelfApp');
      await adjust(dr.staffId, '900.00').expect(200);
      const own = await post(
        owner.token,
        '/compensation/payouts',
        { staffId: dr.staffId, amount: '100.00', treasuryAccountId: cashBoxId },
        k(),
      ).expect(200);
      const first = await post(
        owner.token,
        `/compensation/payouts/${own.body.id}/execute`,
        {},
        k(),
      ).expect(200);
      expect(first.body.selfApproved).toBe(true);

      const second = await makeUser(owner.tenantId, ROLE.OWNER, 'owner2');
      const own2 = await post(
        owner.token,
        '/compensation/payouts',
        { staffId: dr.staffId, amount: '100.00', treasuryAccountId: cashBoxId },
        k(),
      ).expect(200);
      const refused = await post(
        owner.token,
        `/compensation/payouts/${own2.body.id}/execute`,
        {},
        k(),
      );
      expect(refused.status).toBe(403);
      expect(codeOf(refused)).toBe('SELF_APPROVAL_NOT_ALLOWED');
      const other = await post(
        await signFor(second.id, owner.tenantId),
        `/compensation/payouts/${own2.body.id}/execute`,
        {},
        k(),
      ).expect(200);
      expect(other.body.selfApproved).toBe(false);
    });
  });

  // ─────────────────────────────── isolation ─────────────────────────────── //

  describe('tenant isolation', () => {
    it("another clinic's token sees none of this clinic's doctors, balances, payouts or agreements", async () => {
      const dr = await makeDoctor(owner.tenantId, 'Iso');
      await adjust(dr.staffId, '300.00').expect(200);
      const req = await post(
        manager,
        '/compensation/payouts',
        { staffId: dr.staffId, amount: '10.00', treasuryAccountId: cashBoxId },
        k(),
      ).expect(200);

      await get(foreign.token, `/compensation/statements/${dr.staffId}`).expect(
        404,
      );
      await post(
        foreign.token,
        `/compensation/payouts/${req.body.id}/execute`,
        {},
        k(),
      ).expect(404);
      await post(
        foreign.token,
        `/compensation/payouts/${req.body.id}/reject`,
        { reason: 'not mine' },
        k(),
      ).expect(404);
      await post(
        foreign.token,
        '/compensation/adjustments',
        { staffId: dr.staffId, amount: '5', reason: 'cross-tenant' },
        k(),
      ).expect(404);
      await post(
        foreign.token,
        '/compensation/payouts',
        { staffId: dr.staffId, amount: '5', treasuryAccountId: cashBoxId },
        k(),
      ).expect(404);
      const bal = await get(foreign.token, '/compensation/balances').expect(
        200,
      );
      expect(bal.body.data).toEqual([]);
      const list = await get(foreign.token, '/compensation/payouts').expect(
        200,
      );
      expect(list.body.total).toBe(0);
      const ag = await get(foreign.token, '/compensation/agreements').expect(
        200,
      );
      expect(ag.body.data).toEqual([]);
    });

    it('a doctor cannot reach another doctor: the own routes take no id', async () => {
      const other = await makeDoctor(owner.tenantId, 'Other');
      await adjust(other.staffId, '999.00').expect(200);
      const mine = await get(
        doctor.token,
        '/staff/me/compensation/statement',
      ).expect(200);
      expect(mine.body.staff.id).toBe(doctor.staffId);
      expect(mine.body.closing).not.toBe(999);
      await get(
        doctor.token,
        `/staff/me/compensation/statement?staffId=${other.staffId}`,
      ).expect(400);
    });
  });
});
