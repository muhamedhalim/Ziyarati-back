/**
 * Visit checkout over HTTP (real app, real PostgreSQL): the routes behind
 * "End session" on the appointments page and the queue board, further
 * (partial) invoice payments, the invoice / patient reads, and skip before
 * arrival. Pins WHO may do what (owner, receptionist, doctor, nurse, another
 * clinic, anonymous) and that the request can never set a price.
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
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Customer } from '../src/entities/CRM/Customer';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { User } from '../src/entities/Auth&RBAC/User';
import { AppointmentSource, AppointmentStatus } from '../src/entities/enums';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);

describe('Visit checkout — HTTP e2e', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchId: string;
  let receptionist: string;
  let doctor: { staffId: string; token: string };
  let nurse: string;
  let manager: string;
  let slot = 0;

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

  const makeUser = async (slug: string, label: string) => {
    const ds = e2e.dataSource;
    const suffix = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: owner.tenantId } as Tenant,
        email: `${suffix}@example.test`,
        full_name: `T ${suffix}`,
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, user.id, slug);
    return user;
  };

  const makeDoctor = async (label: string) => {
    const user = await makeUser(ROLE.DOCTOR, label);
    const staff = await e2e.dataSource.getRepository(StaffProfile).save(
      e2e.dataSource.getRepository(StaffProfile).create({
        public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
        tenant: { id: owner.tenantId } as Tenant,
        user: { id: user.id } as User,
        title: label,
        is_available_for_booking: true,
      }),
    );
    return { staffId: staff.id, token: await signFor(user.id, owner.tenantId) };
  };

  /** A visit with a server-side fee; one doctor per visit (no overlap constraint hits). */
  const makeVisit = async (
    total: number,
    status = AppointmentStatus.CONFIRMED,
    day = TODAY,
  ) => {
    const ds = e2e.dataSource;
    const suffix = randomUUID().slice(0, 8);
    const staff = await makeDoctor(`d${slot++}`);
    const customer = await ds.getRepository(Customer).save(
      ds.getRepository(Customer).create({
        tenant: { id: owner.tenantId } as Tenant,
        full_name: `Patient ${suffix}`,
        phone: `+9665${suffix}`,
        email: `p-${suffix}@example.test`,
      }),
    );
    const startAt = new Date(`${day}T10:00:00.000Z`);
    const appt = await ds.getRepository(Appointment).save(
      ds.getRepository(Appointment).create({
        tenant: { id: owner.tenantId } as Tenant,
        branch: { id: branchId } as Branch,
        customer: { id: customer.id } as Customer,
        staff: { id: staff.staffId } as StaffProfile,
        start_at: startAt,
        end_at: new Date(startAt.getTime() + 1_800_000),
        status,
        source: AppointmentSource.MANUAL,
        total_amount: total,
        currency: 'SAR',
      }),
    );
    return { id: appt.id, customerId: customer.id, doctorToken: staff.token };
  };

  /** Checkout never ends a consultation: only a visit the doctor already COMPLETED can be invoiced. */
  const makeCompleted = (total: number) =>
    makeVisit(total, AppointmentStatus.COMPLETED);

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

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'vc-owner');
    foreign = await createOwnerFixture(e2e, 'vc-foreign');
    branchId = (
      await e2e.dataSource.getRepository(Branch).save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: owner.tenantId } as Tenant,
          name: 'Checkout Branch',
          timezone: 'UTC',
          is_active: true,
        }),
      )
    ).id;
    receptionist = await signFor(
      (await makeUser(ROLE.RECEPTIONIST, 'recept')).id,
      owner.tenantId,
    );
    nurse = await signFor(
      (await makeUser(ROLE.NURSE, 'nurse')).id,
      owner.tenantId,
    );
    manager = await signFor(
      (await makeUser(ROLE.MANAGER, 'mgr')).id,
      owner.tenantId,
    );
    doctor = await makeDoctor('Doc');
  }, 180_000);

  afterAll(async () => {
    // The owner tenant holds payments + append-only ledger rows (the `transactions`
    // trigger forbids deleting them), so — like the other payment e2e suites — it is
    // not torn down; its ids are random per run.
    await cleanupTenant(e2e, foreign.tenantId);
    await e2e.app.close();
  });

  describe('who may check out', () => {
    it('anonymous → 401', async () => {
      const v = await makeVisit(100);
      await http().get(`${API}/appointments/${v.id}/checkout`).expect(401);
      await http()
        .post(`${API}/appointments/${v.id}/checkout`)
        .send({})
        .expect(401);
    });

    it('doctor and nurse hold no payment.collect → 403 on preview and checkout', async () => {
      const v = await makeVisit(100);
      for (const tok of [v.doctorToken, nurse]) {
        await get(tok, `/appointments/${v.id}/checkout`).expect(403);
        await post(tok, `/appointments/${v.id}/checkout`, {}, 'k').expect(403);
      }
    });

    // Spec 018, OD-10 default: the Manager now runs the clinic's day-to-day money, so it holds
    // payment.collect (granted by FinanceFoundation1730185000000). Authorisation passes.
    it('the manager holds payment.collect (spec 018 OD-10) → may preview a checkout', async () => {
      const v = await makeVisit(100);
      await get(manager, `/appointments/${v.id}/checkout`).expect(200);
    });

    it('another clinic’s owner → 404 (existence is not leaked)', async () => {
      const v = await makeVisit(100);
      await get(foreign.token, `/appointments/${v.id}/checkout`).expect(404);
      await post(
        foreign.token,
        `/appointments/${v.id}/checkout`,
        { payment: { method: 'cash', amount: '100.00' } },
        'k',
      ).expect(404);
    });
  });

  describe('end session + partial payments', () => {
    it('the preview shows the DATABASE fee; the receptionist invoices the completed visit with a part payment, then pays the rest on the SAME invoice', async () => {
      const v = await makeCompleted(1000);

      const pv = await get(
        receptionist,
        `/appointments/${v.id}/checkout`,
      ).expect(200);
      const preview = pv.body.data ?? pv.body;
      expect(preview).toMatchObject({ issuable: true, reason: null });
      expect(preview.invoice).toMatchObject({
        id: null,
        total: 1000,
        balanceDue: 1000,
      });

      const first = await post(
        receptionist,
        `/appointments/${v.id}/checkout`,
        { payment: { method: 'cash', amount: '400.00' } },
        'e2e-1',
      ).expect(200);
      const a = first.body.data ?? first.body;
      expect(a.invoiceCreated).toBe(true);
      expect(a.invoice).toMatchObject({
        total: 1000,
        paid: 400,
        balanceDue: 600,
        paymentStatus: 'PARTIALLY_PAID',
      });
      const row = await e2e.dataSource
        .getRepository(Appointment)
        .findOneByOrFail({ id: v.id });
      expect(row.status).toBe(AppointmentStatus.COMPLETED);

      const second = await post(
        owner.token,
        `/invoices/${a.invoice.id}/payments`,
        { method: 'card', amount: '600.00' },
        'e2e-2',
      ).expect(200);
      const b = second.body.data ?? second.body;
      expect(b.invoice).toMatchObject({
        paid: 1000,
        balanceDue: 0,
        paymentStatus: 'PAID',
      });
      expect(b.invoice.payments.map((p: any) => p.method)).toEqual([
        'cash',
        'card',
      ]);

      // Same invoice throughout: exactly one for the visit.
      const count = await e2e.dataSource.query(
        `SELECT count(*)::int AS n FROM invoices WHERE "appointmentId" = $1`,
        [v.id],
      );
      expect(count[0].n).toBe(1);

      // A third payment is refused.
      await post(
        receptionist,
        `/invoices/${a.invoice.id}/payments`,
        { method: 'cash', amount: '1.00' },
        'e2e-3',
      ).expect(409);
    });

    it('the Idempotency-Key is REQUIRED, and a repeat with the same key returns the same payment', async () => {
      const v = await makeCompleted(200);
      await post(receptionist, `/appointments/${v.id}/checkout`, {
        payment: { method: 'cash', amount: '200.00' },
      }).expect(400);

      const body = { payment: { method: 'cash', amount: '200.00' } };
      const r1 = await post(
        receptionist,
        `/appointments/${v.id}/checkout`,
        body,
        'same',
      ).expect(200);
      const r2 = await post(
        receptionist,
        `/appointments/${v.id}/checkout`,
        body,
        'same',
      ).expect(200);
      expect((r2.body.data ?? r2.body).payment.id).toBe(
        (r1.body.data ?? r1.body).payment.id,
      );
      expect((r2.body.data ?? r2.body).payment.replay).toBe(true);
      const n = await e2e.dataSource.query(
        `SELECT count(*)::int AS n FROM payments WHERE "appointmentId" = $1`,
        [v.id],
      );
      expect(n[0].n).toBe(1);
    });

    it('a burst of identical requests records ONE payment and ONE invoice', async () => {
      const v = await makeCompleted(300);
      const body = { payment: { method: 'cash', amount: '300.00' } };
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          post(receptionist, `/appointments/${v.id}/checkout`, body, 'burst'),
        ),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
      const n = await e2e.dataSource.query(
        `SELECT (SELECT count(*) FROM payments WHERE "appointmentId" = $1)::int AS p,
                (SELECT count(*) FROM invoices WHERE "appointmentId" = $1)::int AS i`,
        [v.id],
      );
      expect(n[0]).toEqual({ p: 1, i: 1 });
    });

    it('the request cannot set a price: extra fields are rejected and a malformed amount is a 400', async () => {
      const v = await makeCompleted(500);
      await post(
        receptionist,
        `/appointments/${v.id}/checkout`,
        { total: 1, payment: { method: 'cash', amount: '500.00' } },
        'x1',
      ).expect(400);
      await post(
        receptionist,
        `/appointments/${v.id}/checkout`,
        { payment: { method: 'cash', amount: '500.00', price: 1 } },
        'x2',
      ).expect(400);
      for (const amount of ['-5', '1e3', '12.345', 'abc', '']) {
        await post(
          receptionist,
          `/appointments/${v.id}/checkout`,
          { payment: { method: 'cash', amount } },
          'x3',
        ).expect(400);
      }
      await post(
        receptionist,
        `/appointments/${v.id}/checkout`,
        { payment: { method: 'bitcoin', amount: '5.00' } },
        'x4',
      ).expect(400);
      // Nothing was written by any of the refusals.
      expect(
        (
          await e2e.dataSource.query(
            `SELECT 1 FROM invoices WHERE "appointmentId" = $1`,
            [v.id],
          )
        ).length,
      ).toBe(0);
    });

    it('an amount above the fee is a 422 and nothing is recorded', async () => {
      const v = await makeCompleted(250);
      await post(
        receptionist,
        `/appointments/${v.id}/checkout`,
        { payment: { method: 'cash', amount: '250.01' } },
        'over',
      ).expect(422);
      const row = await e2e.dataSource
        .getRepository(Appointment)
        .findOneByOrFail({ id: v.id });
      expect(row.status).toBe(AppointmentStatus.COMPLETED);
      const n = await e2e.dataSource.query(
        `SELECT (SELECT count(*) FROM payments WHERE "appointmentId" = $1)::int AS p,
                (SELECT count(*) FROM invoices WHERE "appointmentId" = $1)::int AS i`,
        [v.id],
      );
      expect(n[0]).toEqual({ p: 0, i: 0 });
    });

    it('a visit whose consultation is still open CAN be invoiced and paid by the receptionist; the consultation is untouched', async () => {
      const v = await makeVisit(400); // CONFIRMED: consultation not started
      await get(receptionist, `/appointments/${v.id}/checkout`).expect(200);
      await post(
        receptionist,
        `/appointments/${v.id}/checkout`,
        { payment: { method: 'cash', amount: '150.00' } },
        'open-1',
      ).expect(200);
      // a retry, and a second issue with no payment, never create a 2nd invoice
      await post(
        receptionist,
        `/appointments/${v.id}/checkout`,
        { payment: { method: 'cash', amount: '150.00' } },
        'open-1',
      ).expect(200);
      await post(owner.token, `/appointments/${v.id}/checkout`, {}, 'open-2').expect(200);
      const row = await e2e.dataSource
        .getRepository(Appointment)
        .findOneByOrFail({ id: v.id });
      expect(row.status).toBe(AppointmentStatus.CONFIRMED);
      expect(row.completed_at ?? null).toBeNull();
      const n = await e2e.dataSource.query(
        `SELECT (SELECT count(*) FROM payments WHERE "appointmentId" = $1)::int AS p,
                (SELECT count(*) FROM invoices WHERE "appointmentId" = $1)::int AS i`,
        [v.id],
      );
      expect(n[0]).toEqual({ p: 1, i: 1 });
    });

    it('a doctor can neither preview nor issue an invoice (403), even on their own visit', async () => {
      const v = await makeVisit(400);
      await get(v.doctorToken, `/appointments/${v.id}/checkout`).expect(403);
      await post(v.doctorToken, `/appointments/${v.id}/checkout`, {}, 'doc-1').expect(403);
      const n = await e2e.dataSource.query(
        `SELECT count(*)::int AS i FROM invoices WHERE "appointmentId" = $1`,
        [v.id],
      );
      expect(n[0].i).toBe(0);
    });
  });

  describe('invoice reads', () => {
    it('the receptionist reads an invoice and a patient summary (collect permission) but not the clinic-wide list; the owner reads all; another clinic gets 404', async () => {
      const v = await makeCompleted(700);
      const done = await post(
        receptionist,
        `/appointments/${v.id}/checkout`,
        { payment: { method: 'cash', amount: '300.00' } },
        'rd-1',
      ).expect(200);
      const invoiceId = (done.body.data ?? done.body).invoice.id as string;

      const detail = await get(
        receptionist,
        `/invoices/${invoiceId}/detail`,
      ).expect(200);
      expect((detail.body.data ?? detail.body).balanceDue).toBe(400);

      const fin = await get(
        receptionist,
        `/invoices/customer/${v.customerId}/summary`,
      ).expect(200);
      const f = fin.body.data ?? fin.body;
      expect(f.totals).toEqual([
        {
          currency: 'SAR',
          invoices: 1,
          invoiced: 700,
          paid: 300,
          outstanding: 400,
        },
      ]);

      await get(receptionist, `/invoices`).expect(403);
      const list = await get(
        owner.token,
        `/invoices?customerId=${v.customerId}&paymentStatus=PARTIALLY_PAID`,
      ).expect(200);
      expect(list.body.total).toBe(1);

      await get(foreign.token, `/invoices/${invoiceId}/detail`).expect(404);
      await get(
        foreign.token,
        `/invoices/customer/${v.customerId}/summary`,
      ).expect(404);
      await get(nurse, `/invoices/${invoiceId}/detail`).expect(403);
      await get(
        doctor.token,
        `/invoices/customer/${v.customerId}/summary`,
      ).expect(403);
    });
  });

  describe('queue skip before arrival', () => {
    it('a receptionist can skip a patient who has not arrived: still not arrived, marked skipped, and arrival keeps the skip', async () => {
      const v = await makeVisit(100);
      const s = await post(
        receptionist,
        `/queue/appointments/${v.id}/skip`,
      ).expect(200);
      expect((s.body.data ?? s.body).state).toBe('NOT_ARRIVED');

      const board = await get(
        receptionist,
        `/queue/day?branchId=${branchId}`,
      ).expect(200);
      const row = board.body.data.find((r: any) => r.appointmentId === v.id);
      expect(row).toMatchObject({
        attendance: 'EXPECTED',
        movedToBack: true,
        position: null,
      });

      await post(receptionist, `/queue/appointments/${v.id}/arrived`).expect(
        200,
      );
      const board2 = await get(
        receptionist,
        `/queue/day?branchId=${branchId}`,
      ).expect(200);
      const row2 = board2.body.data.find((r: any) => r.appointmentId === v.id);
      expect(row2).toMatchObject({ attendance: 'WAITING', movedToBack: true });

      // No invoice and no sale came out of any of it.
      expect(
        (
          await e2e.dataSource.query(
            `SELECT 1 FROM invoices WHERE "appointmentId" = $1`,
            [v.id],
          )
        ).length,
      ).toBe(0);
      expect(
        (
          await e2e.dataSource.query(
            `SELECT 1 FROM consultation_sales WHERE "appointmentId" = $1`,
            [v.id],
          )
        ).length,
      ).toBe(0);
    });

    it('another clinic cannot skip this visit (404)', async () => {
      const v = await makeVisit(100);
      await post(foreign.token, `/queue/appointments/${v.id}/skip`).expect(404);
    });
  });
});
