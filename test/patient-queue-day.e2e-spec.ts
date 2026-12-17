/**
 * Daily appointment board (`GET /queue/day`) + reception attendance
 * (`POST /queue/appointments/:id/{arrived|absent|skip}`).
 *
 * The board is DERIVED from appointments, so there is no sync job to prove —
 * these tests pin the observable guarantees instead:
 *   - an appointment appears on its own branch-local day with NO check-in;
 *   - owner / receptionist see every doctor, a doctor sees only their own
 *     (server-enforced, `staffId` ignored), another clinic sees nothing;
 *   - arrived / absent / skip move the right states exactly once, are refused
 *     off-day, and a burst of concurrent "arrived" creates ONE queue entry.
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
import { AppointmentStatusLog } from '../src/entities/Calendar&Appointments/AppointmentStatusLog';
import { QueueEntry } from '../src/entities/Calendar&Appointments/QueueEntry';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Customer } from '../src/entities/CRM/Customer';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { User } from '../src/entities/Auth&RBAC/User';
import { AppointmentSource, AppointmentStatus } from '../src/entities/enums';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const TODAY = ymd(new Date());
const TOMORROW = ymd(new Date(Date.now() + 86_400_000));

describe('Patient queue — daily board + attendance (HTTP e2e)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchId: string;
  let foreignBranchId: string;
  let doctorA: { staffId: string; token: string };
  let doctorB: { staffId: string; token: string };
  let receptionistToken: string;

  const token = (userId: string, tenantId: string) =>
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

  const makeUserWithRole = async (
    tenantId: string,
    slug: string,
    label: string,
  ) => {
    const ds = e2e.dataSource;
    const suffix = `${label}-${randomUUID().slice(0, 8)}`
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-');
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

  const makeDoctor = async (label: string) => {
    const ds = e2e.dataSource;
    const user = await makeUserWithRole(owner.tenantId, ROLE.DOCTOR, label);
    const staff = await ds.getRepository(StaffProfile).save(
      ds.getRepository(StaffProfile).create({
        public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
        tenant: { id: owner.tenantId } as Tenant,
        user: { id: user.id } as User,
        is_available_for_booking: true,
      }),
    );
    return { staffId: staff.id, token: await token(user.id, owner.tenantId) };
  };

  const makeBranch = async (tenantId: string, name: string) =>
    (
      await e2e.dataSource.getRepository(Branch).save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: tenantId } as Tenant,
          name,
          timezone: 'UTC',
          is_active: true,
        }),
      )
    ).id;

  /** Inserts an appointment directly (the booking engine is not under test). */
  const makeAppointment = async (
    staffId: string,
    day: string,
    hhmm: string,
    over: { tenantId?: string; branch?: string } = {},
  ) => {
    const ds = e2e.dataSource;
    const tenantId = over.tenantId ?? owner.tenantId;
    const suffix = randomUUID().slice(0, 8);
    const customer = await ds.getRepository(Customer).save(
      ds.getRepository(Customer).create({
        tenant: { id: tenantId } as Tenant,
        full_name: `Patient ${suffix}`,
        phone: `+9665${suffix}`,
        email: `p-${suffix}@example.test`,
      }),
    );
    const startAt = new Date(`${day}T${hhmm}:00.000Z`);
    const appt = await ds.getRepository(Appointment).save(
      ds.getRepository(Appointment).create({
        tenant: { id: tenantId } as Tenant,
        branch: { id: over.branch ?? branchId } as Branch,
        customer: { id: customer.id } as Customer,
        staff: { id: staffId } as StaffProfile,
        start_at: startAt,
        end_at: new Date(startAt.getTime() + 1_800_000),
        status: AppointmentStatus.CONFIRMED,
        source: AppointmentSource.MANUAL,
        currency: 'SAR',
      }),
    );
    return appt.id;
  };

  const http = () => request(e2e.app.getHttpServer());
  const day = (tok: string, params: Record<string, string>) =>
    http()
      .get(`${API}/queue/day`)
      .query(params)
      .set(...authHeader(tok));
  const act = (
    tok: string,
    action: 'arrived' | 'absent' | 'skip',
    appointmentId: string,
  ) =>
    http()
      .post(`${API}/queue/appointments/${appointmentId}/${action}`)
      .set(...authHeader(tok))
      .send();
  const rowFor = (body: any, appointmentId: string) =>
    body.data.find((r: any) => r.appointmentId === appointmentId);

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'qday-owner');
    foreign = await createOwnerFixture(e2e, 'qday-foreign');
    branchId = await makeBranch(owner.tenantId, 'Day Branch');
    foreignBranchId = await makeBranch(foreign.tenantId, 'Foreign Branch');
    doctorA = await makeDoctor('Doctor A');
    doctorB = await makeDoctor('Doctor B');
    const recept = await makeUserWithRole(
      owner.tenantId,
      ROLE.RECEPTIONIST,
      'recept',
    );
    receptionistToken = await token(recept.id, owner.tenantId);
  }, 120_000);

  afterAll(async () => {
    await cleanupTenant(e2e, owner.tenantId);
    await cleanupTenant(e2e, foreign.tenantId);
    await e2e.app.close();
  });

  describe('visibility + sync', () => {
    let aToday: string;
    let bToday: string;
    let aTomorrow: string;

    beforeAll(async () => {
      aToday = await makeAppointment(doctorA.staffId, TODAY, '09:00');
      bToday = await makeAppointment(doctorB.staffId, TODAY, '09:30');
      aTomorrow = await makeAppointment(doctorA.staffId, TOMORROW, '09:00');
    });

    it('owner sees every doctor’s appointment for today with NO check-in, and not tomorrow’s', async () => {
      const res = await day(owner.token, { branchId }).expect(200);
      expect(res.body.date).toBe(TODAY);
      expect(res.body.isToday).toBe(true);
      expect(res.body.scope.staff).toBe('ALL');
      expect(rowFor(res.body, aToday)).toMatchObject({
        attendance: 'EXPECTED',
        entryId: null,
      });
      expect(rowFor(res.body, bToday)).toBeDefined();
      expect(rowFor(res.body, aTomorrow)).toBeUndefined();
    });

    it('a future appointment appears on its own day (read-only there)', async () => {
      const res = await day(owner.token, { branchId, date: TOMORROW }).expect(
        200,
      );
      expect(res.body.isToday).toBe(false);
      expect(rowFor(res.body, aTomorrow)).toBeDefined();
      expect(rowFor(res.body, aToday)).toBeUndefined();
    });

    it('the receptionist sees all doctors of the clinic', async () => {
      const res = await day(receptionistToken, { branchId }).expect(200);
      expect(rowFor(res.body, aToday)).toBeDefined();
      expect(rowFor(res.body, bToday)).toBeDefined();
    });

    it('a doctor sees ONLY their own appointments — a foreign staffId is ignored', async () => {
      const own = await day(doctorA.token, { branchId }).expect(200);
      expect(own.body.scope.staff).toBe('OWN');
      expect(rowFor(own.body, aToday)).toBeDefined();
      expect(rowFor(own.body, bToday)).toBeUndefined();

      const tryOther = await day(doctorA.token, {
        branchId,
        staffId: doctorB.staffId,
      }).expect(200);
      expect(rowFor(tryOther.body, bToday)).toBeUndefined();
      expect(rowFor(tryOther.body, aToday)).toBeDefined();
    });

    it('another clinic gets 404 for our branch and never sees our appointments', async () => {
      await day(foreign.token, { branchId }).expect(404);
      const mine = await day(foreign.token, {
        branchId: foreignBranchId,
      }).expect(200);
      expect(mine.body.data).toEqual([]);
    });

    it('repeated reads are stable (idempotent, nothing created by reading)', async () => {
      await day(owner.token, { branchId }).expect(200);
      await day(owner.token, { branchId }).expect(200);
      const entries = await e2e.dataSource
        .getRepository(QueueEntry)
        .count({ where: { tenant: { id: owner.tenantId } } });
      expect(entries).toBe(0);
    });

    it('rejects a malformed date', async () => {
      await day(owner.token, { branchId, date: '2026-11-11T00:00:00Z' }).expect(
        400,
      );
    });
  });

  describe('attendance', () => {
    it('arrived creates ONE entry (WAITING, position 1); a second arrived is a 409', async () => {
      const appt = await makeAppointment(doctorA.staffId, TODAY, '10:00');
      await act(receptionistToken, 'arrived', appt).expect(200);

      const board = await day(owner.token, { branchId }).expect(200);
      expect(rowFor(board.body, appt)).toMatchObject({ attendance: 'WAITING' });
      expect(rowFor(board.body, appt).entryId).toBeTruthy();

      await act(receptionistToken, 'arrived', appt).expect(409);
      const count = await e2e.dataSource
        .getRepository(QueueEntry)
        .count({ where: { appointment: { id: appt } } });
      expect(count).toBe(1);
    });

    it('10 concurrent "arrived" requests create exactly ONE queue entry', async () => {
      const appt = await makeAppointment(doctorA.staffId, TODAY, '10:30');
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          act(receptionistToken, 'arrived', appt),
        ),
      );
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.every((r) => r.status === 200 || r.status === 409)).toBe(
        true,
      );
      const count = await e2e.dataSource
        .getRepository(QueueEntry)
        .count({ where: { appointment: { id: appt } } });
      expect(count).toBe(1);
    });

    it('skip moves an arrived patient to the BACK of the line (state stays WAITING)', async () => {
      const appt = await makeAppointment(doctorA.staffId, TODAY, '11:00');
      // Another doctor: one doctor's 30-minute slots may not overlap.
      const later = await makeAppointment(doctorB.staffId, TODAY, '11:15');
      await act(receptionistToken, 'arrived', appt).expect(200);
      await act(receptionistToken, 'arrived', later).expect(200);

      let board = await day(owner.token, { branchId }).expect(200);
      expect(rowFor(board.body, appt).position).toBeLessThan(
        rowFor(board.body, later).position,
      );

      await act(receptionistToken, 'skip', appt).expect(200);
      board = await day(owner.token, { branchId }).expect(200);
      // Skip is a re-order, not a state change: still WAITING, now behind `later`.
      expect(rowFor(board.body, appt).attendance).toBe('WAITING');
      expect(rowFor(board.body, appt).position).toBeGreaterThan(
        rowFor(board.body, later).position,
      );

      // A repeat skip just re-stamps the same entry — never a second one.
      await act(receptionistToken, 'skip', appt).expect(200);
      const count = await e2e.dataSource
        .getRepository(QueueEntry)
        .count({ where: { appointment: { id: appt } } });
      expect(count).toBe(1);

      // The patient is still in the line, so `arrived` is a clean 409.
      await act(receptionistToken, 'arrived', appt).expect(409);
    });

    it('skip works BEFORE arrival: still not arrived, one NOT_ARRIVED row; arrival keeps the skip and the patient joins the back', async () => {
      const early = await makeAppointment(doctorA.staffId, TODAY, '20:00');
      const later = await makeAppointment(doctorB.staffId, TODAY, '20:10');
      await act(receptionistToken, 'skip', early).expect(200);

      let board = await day(owner.token, { branchId }).expect(200);
      expect(rowFor(board.body, early)).toMatchObject({
        attendance: 'EXPECTED',
        position: null,
        movedToBack: true,
        arrivedAt: null,
      });
      const rows = await e2e.dataSource
        .getRepository(QueueEntry)
        .find({ where: { appointment: { id: early } } });
      expect(rows).toHaveLength(1);
      expect(rows[0].state).toBe('NOT_ARRIVED');
      expect(rows[0].arrived_at).toBeNull();

      // Repeated / concurrent skips never add a row.
      await Promise.all(
        [1, 2, 3].map(() => act(receptionistToken, 'skip', early).expect(200)),
      );
      expect(
        await e2e.dataSource
          .getRepository(QueueEntry)
          .count({ where: { appointment: { id: early } } }),
      ).toBe(1);

      // Arrival in the opposite order: the skipped patient arrives LAST... and stays behind
      // even though their appointment is the earlier one.
      await act(receptionistToken, 'arrived', later).expect(200);
      await act(receptionistToken, 'arrived', early).expect(200);
      board = await day(owner.token, { branchId }).expect(200);
      expect(rowFor(board.body, early).attendance).toBe('WAITING');
      expect(rowFor(board.body, early).position).toBeGreaterThan(
        rowFor(board.body, later).position,
      );
      expect(
        await e2e.dataSource
          .getRepository(QueueEntry)
          .count({ where: { appointment: { id: early } } }),
      ).toBe(1);

      // Skipping must not have ended anything or issued anything.
      const a = await e2e.dataSource
        .getRepository(Appointment)
        .findOneOrFail({ where: { id: early } });
      expect(a.status).toBe(AppointmentStatus.CONFIRMED);
      expect(
        (
          await e2e.dataSource.query(
            'SELECT 1 FROM invoices WHERE "appointmentId" = $1',
            [early],
          )
        ).length,
      ).toBe(0);
    });

    it('absent on an expected patient records NO_SHOW on the appointment exactly once', async () => {
      const appt = await makeAppointment(doctorA.staffId, TODAY, '11:30');
      await act(receptionistToken, 'absent', appt).expect(200);

      const a = await e2e.dataSource
        .getRepository(Appointment)
        .findOneOrFail({ where: { id: appt } });
      expect(a.status).toBe(AppointmentStatus.NO_SHOW);
      const logs = await e2e.dataSource
        .getRepository(AppointmentStatusLog)
        .count({
          where: {
            appointment: { id: appt },
            status: AppointmentStatus.NO_SHOW,
          },
        });
      expect(logs).toBe(1);

      await act(receptionistToken, 'absent', appt).expect(409); // repeat is clean
      const board = await day(owner.token, { branchId }).expect(200);
      expect(rowFor(board.body, appt).attendance).toBe('NO_SHOW');
    });

    it('absent on an arrived patient closes the entry and records NO_SHOW once', async () => {
      const appt = await makeAppointment(doctorA.staffId, TODAY, '12:00');
      await act(receptionistToken, 'arrived', appt).expect(200);
      await act(receptionistToken, 'absent', appt).expect(200);
      const logs = await e2e.dataSource
        .getRepository(AppointmentStatusLog)
        .count({
          where: {
            appointment: { id: appt },
            status: AppointmentStatus.NO_SHOW,
          },
        });
      expect(logs).toBe(1);
    });

    it('is refused off-day (NOT_TODAY) — a future appointment cannot be marked', async () => {
      const appt = await makeAppointment(doctorA.staffId, TOMORROW, '13:00');
      const res = await act(receptionistToken, 'arrived', appt).expect(409);
      expect(JSON.stringify(res.body)).toContain('NOT_TODAY');
    });

    it('a doctor can mark their own patient but another doctor’s is a 404', async () => {
      const own = await makeAppointment(doctorA.staffId, TODAY, '13:30');
      const theirs = await makeAppointment(doctorB.staffId, TODAY, '14:00');
      await act(doctorA.token, 'arrived', own).expect(200);
      await act(doctorA.token, 'arrived', theirs).expect(404);
      await act(doctorA.token, 'absent', theirs).expect(404);
      await act(doctorA.token, 'skip', theirs).expect(404);
    });

    it('another clinic cannot act on our appointment (404)', async () => {
      const appt = await makeAppointment(doctorA.staffId, TODAY, '14:30');
      await act(foreign.token, 'arrived', appt).expect(404);
      await act(foreign.token, 'absent', appt).expect(404);
    });

    it('an unauthenticated caller is refused', async () => {
      const appt = await makeAppointment(doctorA.staffId, TODAY, '15:00');
      await http()
        .post(`${API}/queue/appointments/${appt}/arrived`)
        .send()
        .expect(401);
    });
  });

  /**
   * Regression: `GET /queue/day` answered 500 for a branch with a visit whose patient
   * had been deleted. `DELETE /crm/customers/:id` is a soft delete and keeps the
   * visits; TypeORM leaves soft-deleted rows out of a joined relation, so the
   * board read `customer.id` of null. One such visit took the whole board down.
   */
  describe('visits whose patient, doctor or appointment was deleted', () => {
    let deletedBranch: string;

    const customerOf = async (appointmentId: string) =>
      (
        await e2e.dataSource.query(
          `SELECT c.id, c.full_name FROM appointments a JOIN customers c ON c.id = a."customerId" WHERE a.id = $1`,
          [appointmentId],
        )
      )[0] as { id: string; full_name: string };
    const deletePatient = async (appointmentId: string) => {
      const patient = await customerOf(appointmentId);
      await http()
        .delete(`${API}/crm/customers/${patient.id}`)
        .set(...authHeader(owner.token))
        .expect(200);
      return patient;
    };
    const list = (tok: string, params: Record<string, string>) =>
      http()
        .get(`${API}/queue`)
        .query(params)
        .set(...authHeader(tok));

    beforeAll(async () => {
      deletedBranch = await makeBranch(owner.tenantId, 'Deleted Patients');
    });

    it('the board still loads and names the patient; the rest of the day is intact', async () => {
      const gone = await makeAppointment(doctorA.staffId, TODAY, '16:00', {
        branch: deletedBranch,
      });
      const kept = await makeAppointment(doctorB.staffId, TODAY, '16:00', {
        branch: deletedBranch,
      });
      const patient = await deletePatient(gone);

      for (const tok of [owner.token, receptionistToken]) {
        const res = await day(tok, { branchId: deletedBranch }).expect(200);
        expect(res.body.data).toHaveLength(2);
        expect(rowFor(res.body, gone).customer).toMatchObject({
          id: patient.id,
          fullName: patient.full_name,
        });
        expect(rowFor(res.body, kept)).toBeDefined();
      }
      // A doctor is still confined to their own visits, another clinic to none.
      const own = await day(doctorB.token, { branchId: deletedBranch });
      expect(own.status).toBe(200);
      expect(own.body.data.map((r: any) => r.appointmentId)).toEqual([kept]);
      await day(foreign.token, { branchId: deletedBranch }).expect(404);
    });

    it('the visit can still be processed: skip, arrived, live queue, start', async () => {
      const appt = await makeAppointment(doctorA.staffId, TODAY, '17:00', {
        branch: deletedBranch,
      });
      const patient = await deletePatient(appt);
      await act(receptionistToken, 'skip', appt).expect(200);
      const arrived = await act(receptionistToken, 'arrived', appt).expect(200);
      expect(arrived.body.customer.id).toBe(patient.id);

      const live = await list(owner.token, { branchId: deletedBranch }).expect(
        200,
      );
      expect(live.body.data.map((r: any) => r.appointment.id)).toContain(appt);
      await http()
        .post(`${API}/queue/${arrived.body.id}/start`)
        .set(...authHeader(owner.token))
        .send()
        .expect(200);

      const noShow = await makeAppointment(doctorB.staffId, TODAY, '17:00', {
        branch: deletedBranch,
      });
      await deletePatient(noShow);
      await act(receptionistToken, 'absent', noShow).expect(200);
    });

    it('a removed doctor’s visits stay on the board under their name', async () => {
      const leaver = await makeDoctor('Leaver');
      const appt = await makeAppointment(leaver.staffId, TODAY, '18:00', {
        branch: deletedBranch,
      });
      await e2e.dataSource
        .getRepository(StaffProfile)
        .softDelete({ id: leaver.staffId });
      const res = await day(owner.token, { branchId: deletedBranch }).expect(
        200,
      );
      expect(rowFor(res.body, appt).staff).toMatchObject({
        id: leaver.staffId,
      });
      await act(receptionistToken, 'arrived', appt).expect(200);
    });

    it('a deleted appointment leaves the board AND the live queue, without breaking either', async () => {
      const appt = await makeAppointment(doctorA.staffId, TODAY, '19:00', {
        branch: deletedBranch,
      });
      await act(receptionistToken, 'arrived', appt).expect(200);
      await act(receptionistToken, 'absent', appt).expect(200);
      await http()
        .delete(`${API}/appointments/${appt}`)
        .set(...authHeader(owner.token))
        .expect((r) => expect(r.status).toBeLessThan(300));

      const board = await day(owner.token, { branchId: deletedBranch });
      expect(board.status).toBe(200);
      expect(rowFor(board.body, appt)).toBeUndefined();
      const live = await list(owner.token, { branchId: deletedBranch });
      expect(live.status).toBe(200);
      expect(live.body.data.map((r: any) => r.appointment.id)).not.toContain(
        appt,
      );
      await act(receptionistToken, 'arrived', appt).expect(404);
    });
  });

  describe('empty days and invalid input', () => {
    it('a branch with no appointments answers 200 with an empty board', async () => {
      const empty = await makeBranch(owner.tenantId, 'Empty Branch');
      for (const tok of [owner.token, receptionistToken, doctorA.token]) {
        const res = await day(tok, { branchId: empty }).expect(200);
        expect(res.body).toMatchObject({
          data: [],
          date: TODAY,
          isToday: true,
        });
      }
    });

    it.each([
      ['no branchId', {}],
      ['a branchId that is not a UUID', { branchId: 'main' }],
      ['an empty branchId', { branchId: '' }],
    ])('%s is a 400', async (_label, params) => {
      await day(owner.token, params as Record<string, string>).expect(400);
    });

    it.each(['2026-02-31', '2026-04-31', '2026-13-01', '11/11/2026', ''])(
      'date "%s" is a 400, also when the branch has visits',
      async (date) => {
        await day(owner.token, { branchId, date }).expect(400);
      },
    );

    it('a staffId that is not a UUID is a 400', async () => {
      await day(owner.token, { branchId, staffId: 'dr-a' }).expect(400);
    });

    it('an unknown or deleted branch is the same 404 as another clinic’s', async () => {
      await day(owner.token, { branchId: randomUUID() }).expect(404);
      const closed = await makeBranch(owner.tenantId, 'Closed Branch');
      await e2e.dataSource.getRepository(Branch).softDelete({ id: closed });
      await day(owner.token, { branchId: closed }).expect(404);
      await day(owner.token, { branchId: foreignBranchId }).expect(404);
    });

    it('needs a session', async () => {
      await http().get(`${API}/queue/day`).query({ branchId }).expect(401);
    });
  });
});
