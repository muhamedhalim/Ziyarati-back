/**
 * Pending queue visits — `GET /queue/pending`, `GET /queue/pending/count`,
 * `POST /queue/pending/:appointmentId/{cancel|dismiss}` — over real HTTP and
 * the real (migrations-built) Postgres.
 *
 * "The day ends" is simulated exactly as production experiences it: the
 * visit's appointment and queue entry are moved one branch-local day into the
 * past, then the REAL day-close sweep (`closeUnresolvedEntries`) runs. Nothing
 * is mocked.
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
import { PatientQueueService } from '../src/modules/patient-queue/patient-queue.service';
import { QueuePendingService } from '../src/modules/patient-queue/queue-pending.service';
import { FieldCipherRegistry } from '../src/common/crypto/field-cipher.registry';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);

describe('Patient queue — pending visits (HTTP e2e)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchId: string;
  let foreignBranchId: string;
  let doctorA: { staffId: string; token: string };
  let doctorB: { staffId: string; token: string };
  let foreignDoctor: { staffId: string };
  let receptionistToken: string;
  let nurseToken: string;
  let managerToken: string;

  // Every appointment gets its own minute of the day, so moving visits into
  // the past can never collide with another doctor slot (no-overlap rule).
  let minute = 6 * 60;
  const nextTime = () => {
    minute += 31;
    const h = String(Math.floor(minute / 60) % 24).padStart(2, '0');
    const m = String(minute % 60).padStart(2, '0');
    return `${h}:${m}`;
  };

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

  const makeDoctor = async (tenantId: string, label: string) => {
    const ds = e2e.dataSource;
    const user = await makeUserWithRole(tenantId, ROLE.DOCTOR, label);
    const staff = await ds.getRepository(StaffProfile).save(
      ds.getRepository(StaffProfile).create({
        public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
        tenant: { id: tenantId } as Tenant,
        user: { id: user.id } as User,
        is_available_for_booking: true,
      }),
    );
    return { staffId: staff.id, token: await token(user.id, tenantId) };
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

  /** A CONFIRMED appointment TODAY (the booking engine is not under test). */
  const makeAppointment = async (
    staffId: string,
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
    const startAt = new Date(`${TODAY}T${nextTime()}:00.000Z`);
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
        total_amount: 150,
      }),
    );
    return appt.id;
  };

  const http = () => request(e2e.app.getHttpServer());
  const attend = (tok: string, action: 'arrived' | 'absent', id: string) =>
    http()
      .post(`${API}/queue/appointments/${id}/${action}`)
      .set(...authHeader(tok))
      .send();
  const transition = (
    tok: string,
    action: 'start' | 'complete',
    entryId: string,
  ) =>
    http()
      .post(`${API}/queue/${entryId}/${action}`)
      .set(...authHeader(tok))
      .send();
  const pendingList = (tok: string, query: Record<string, string> = {}) =>
    http()
      .get(`${API}/queue/pending`)
      .query({ limit: '100', ...query })
      .set(...authHeader(tok));
  const pendingCount = async (tok: string) =>
    (
      await http()
        .get(`${API}/queue/pending/count`)
        .set(...authHeader(tok))
        .expect(200)
    ).body.count as number;
  const resolve = (
    tok: string,
    action: 'cancel' | 'dismiss',
    id: string,
    body: Record<string, unknown> = {},
  ) =>
    http()
      .post(`${API}/queue/pending/${id}/${action}`)
      .set(...authHeader(tok))
      .send(body);
  const inPending = (body: any, id: string) =>
    body.data.find((r: any) => r.appointmentId === id);

  const entryIdOf = async (appointmentId: string) =>
    (
      await e2e.dataSource.query(
        `SELECT id FROM queue_entries WHERE "appointmentId" = $1 ORDER BY created_at DESC LIMIT 1`,
        [appointmentId],
      )
    )[0]?.id as string;
  const statusOf = async (appointmentId: string) =>
    (
      await e2e.dataSource
        .getRepository(Appointment)
        .findOneOrFail({ where: { id: appointmentId } })
    ).status;
  const resolutionsOf = async (appointmentId: string) =>
    e2e.dataSource.query(
      `SELECT * FROM queue_pending_resolutions WHERE "appointmentId" = $1`,
      [appointmentId],
    );

  /**
   * The day ends: the visit moves `days` branch-local days into the past
   * (appointment AND its queue entry), then the real hourly day-close sweep
   * runs — exactly the state a clinic finds the next morning.
   */
  const endDay = async (ids: string[], days = 1) => {
    await e2e.dataSource.query(
      `UPDATE appointments
          SET start_at = start_at - make_interval(days => $2),
              end_at = end_at - make_interval(days => $2)
        WHERE id = ANY($1::uuid[])`,
      [ids, days],
    );
    await e2e.dataSource.query(
      `UPDATE queue_entries SET business_date = business_date - $2::int
        WHERE "appointmentId" = ANY($1::uuid[])`,
      [ids, days],
    );
    await e2e.app.get(PatientQueueService).closeUnresolvedEntries();
  };

  /** Every money-bearing row of a visit, for before/after comparison. */
  const financialSnapshot = async (appointmentId: string) => {
    const rows = async (table: string) =>
      e2e.dataSource.query(
        `SELECT to_jsonb(t) AS row FROM "${table}" t WHERE "appointmentId" = $1 ORDER BY id`,
        [appointmentId],
      );
    const appt = await e2e.dataSource.query(
      `SELECT status, payment_status, total_amount, currency FROM appointments WHERE id = $1`,
      [appointmentId],
    );
    return {
      appt,
      sales: await rows('consultation_sales'),
      invoices: await rows('invoices'),
      payments: await rows('payments'),
      statusLogs: await rows('appointment_status_logs'),
    };
  };

  /** An arrived patient whose consultation never started, after the day ended. */
  const pendingNotStarted = async (staff = doctorA) => {
    const id = await makeAppointment(staff.staffId);
    await attend(receptionistToken, 'arrived', id).expect(200);
    await endDay([id]);
    return id;
  };

  /** A consultation that was started but never completed, after the day ended. */
  const pendingNotCompleted = async (staff = doctorA) => {
    const id = await makeAppointment(staff.staffId);
    await attend(receptionistToken, 'arrived', id).expect(200);
    await transition(staff.token, 'start', await entryIdOf(id)).expect(200);
    await endDay([id]);
    return id;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'qpend-owner');
    foreign = await createOwnerFixture(e2e, 'qpend-foreign');
    branchId = await makeBranch(owner.tenantId, 'Pending Branch');
    foreignBranchId = await makeBranch(foreign.tenantId, 'Foreign Branch');
    doctorA = await makeDoctor(owner.tenantId, 'Doctor A');
    doctorB = await makeDoctor(owner.tenantId, 'Doctor B');
    foreignDoctor = await makeDoctor(foreign.tenantId, 'Foreign Doctor');
    receptionistToken = await token(
      (await makeUserWithRole(owner.tenantId, ROLE.RECEPTIONIST, 'recept')).id,
      owner.tenantId,
    );
    nurseToken = await token(
      (await makeUserWithRole(owner.tenantId, ROLE.NURSE, 'nurse')).id,
      owner.tenantId,
    );
    managerToken = await token(
      (await makeUserWithRole(owner.tenantId, ROLE.MANAGER, 'manager')).id,
      owner.tenantId,
    );
  }, 120_000);

  afterAll(async () => {
    await cleanupTenant(e2e, owner.tenantId);
    await cleanupTenant(e2e, foreign.tenantId);
    await e2e.app.close();
  });

  describe('detection', () => {
    it('S1+S2: arrived, never started → after the day ends it is pending (NOT_STARTED), visible the next day and on every reload', async () => {
      const id = await makeAppointment(doctorA.staffId);
      await attend(receptionistToken, 'arrived', id).expect(200);

      // Still today: part of the live board, not pending yet.
      let list = await pendingList(owner.token).expect(200);
      expect(inPending(list.body, id)).toBeUndefined();

      await endDay([id]);
      // The sweep closed the queue row, the appointment itself is untouched…
      const [entry] = await e2e.dataSource.query(
        `SELECT state FROM queue_entries WHERE "appointmentId" = $1`,
        [id],
      );
      expect(entry.state).toBe('CANCELLED');
      expect(await statusOf(id)).toBe(AppointmentStatus.CONFIRMED);

      // …and the visit no longer silently disappears: it is pending.
      list = await pendingList(owner.token).expect(200);
      expect(inPending(list.body, id)).toMatchObject({
        reason: 'NOT_STARTED',
        appointment: { status: 'CONFIRMED' },
        branch: { id: branchId },
        staff: { id: doctorA.staffId },
      });
      expect(inPending(list.body, id).arrivedAt).toBeTruthy();

      // Several days later and across reloads it is still there.
      await endDay([id], 2);
      for (let i = 0; i < 2; i++) {
        list = await pendingList(owner.token).expect(200);
        expect(inPending(list.body, id)).toBeDefined();
      }
    });

    it("carries the patient's ID number, decrypted, and only for callers holding crm.customers.read", async () => {
      const id = await pendingNotStarted();
      let list = await pendingList(owner.token).expect(200);
      expect(inPending(list.body, id).customer.nationalId).toBeNull();

      await e2e.dataSource.query(
        `UPDATE customers SET national_id = $2
          WHERE id = (SELECT "customerId" FROM appointments WHERE id = $1)`,
        [id, 'sealed:0123456789'],
      );
      // The list is raw SQL, which bypasses the entity: prove it still decrypts.
      const previous = FieldCipherRegistry.current();
      FieldCipherRegistry.set({
        encrypt: (v) => v,
        decrypt: (v) => v?.replace(/^sealed:/, ''),
      });
      try {
        list = await pendingList(owner.token).expect(200);
        expect(inPending(list.body, id).customer.nationalId).toBe('0123456789');

        const withoutCrm = await e2e.app
          .get(QueuePendingService)
          .list(
            owner.tenantId,
            { id: owner.userId, permissions: ['appointments.read'] },
            { limit: 100 },
          );
        expect(inPending(withoutCrm, id).customer).not.toHaveProperty(
          'nationalId',
        );
      } finally {
        if (previous) FieldCipherRegistry.set(previous);
        else FieldCipherRegistry.clear();
      }
      // Leave nothing pending behind for the count-based tests.
      await resolve(owner.token, 'dismiss', id).expect(200);
    });

    it('S3: started but never completed → pending (NOT_COMPLETED)', async () => {
      const id = await pendingNotCompleted();
      expect(await statusOf(id)).toBe(AppointmentStatus.IN_PROGRESS);
      const list = await pendingList(owner.token).expect(200);
      expect(inPending(list.body, id)).toMatchObject({
        reason: 'NOT_COMPLETED',
        appointment: { status: 'IN_PROGRESS' },
      });
      expect(inPending(list.body, id).startedAt).toBeTruthy();
    });

    it('S4: a started AND completed consultation is never pending', async () => {
      const id = await makeAppointment(doctorA.staffId);
      await attend(receptionistToken, 'arrived', id).expect(200);
      const entryId = await entryIdOf(id);
      await transition(doctorA.token, 'start', entryId).expect(200);
      await transition(doctorA.token, 'complete', entryId).expect(200);
      await endDay([id]);
      const list = await pendingList(owner.token).expect(200);
      expect(inPending(list.body, id)).toBeUndefined();
    });

    it('respects recorded outcomes: a no-show and a never-arrived booking are not pending', async () => {
      const absent = await makeAppointment(doctorB.staffId);
      await attend(receptionistToken, 'absent', absent).expect(200);
      const neverArrived = await makeAppointment(doctorB.staffId);
      await endDay([absent, neverArrived]);
      const list = await pendingList(owner.token).expect(200);
      expect(inPending(list.body, absent)).toBeUndefined();
      expect(inPending(list.body, neverArrived)).toBeUndefined();
    });

    it('reading creates nothing, and a today visit cannot be resolved (409 NOT_PENDING)', async () => {
      const id = await makeAppointment(doctorA.staffId);
      await attend(receptionistToken, 'arrived', id).expect(200);
      await pendingList(owner.token).expect(200);
      await pendingCount(owner.token);
      const res = await resolve(owner.token, 'dismiss', id).expect(409);
      expect(JSON.stringify(res.body)).toContain('NOT_PENDING');
      expect(await resolutionsOf(id)).toHaveLength(0);
      // Clean up the live entry so later counts are not affected by it.
      await attend(receptionistToken, 'absent', id).expect(200);
    });
  });

  describe('badge count', () => {
    it('S5+S6: the count equals the list total and drops after a cancellation and after a dismissal', async () => {
      const a = await pendingNotStarted(doctorB);
      const b = await pendingNotCompleted(doctorB);

      const before = await pendingCount(owner.token);
      const list = await pendingList(owner.token).expect(200);
      expect(before).toBe(list.body.total);
      expect(inPending(list.body, a)).toBeDefined();
      expect(inPending(list.body, b)).toBeDefined();

      await resolve(owner.token, 'cancel', a, {
        reason: 'Patient left',
      }).expect(200);
      expect(await pendingCount(owner.token)).toBe(before - 1);

      await resolve(owner.token, 'dismiss', b).expect(200);
      expect(await pendingCount(owner.token)).toBe(before - 2);
    });
  });

  describe('Mark as cancelled', () => {
    it('S10: follows the existing cancellation workflow and leaves the pending list', async () => {
      const id = await pendingNotStarted();
      const res = await resolve(owner.token, 'cancel', id, {
        reason: 'Never seen by the doctor',
      }).expect(200);
      expect(res.body).toMatchObject({
        appointmentId: id,
        resolution: 'CANCELLED',
        appointmentStatus: 'CANCELLED',
        alreadyResolved: false,
      });

      expect(await statusOf(id)).toBe(AppointmentStatus.CANCELLED);
      // The workflow's own records: cancellation row (reason + actor), status log, history, audit.
      const [cancellation] = await e2e.dataSource.query(
        `SELECT reason, "cancelledById" AS by FROM appointment_cancellations WHERE "appointmentId" = $1`,
        [id],
      );
      expect(cancellation.reason).toBe('Never seen by the doctor');
      expect(cancellation.by).toBe(owner.userId);
      const logs = await e2e.dataSource.query(
        `SELECT 1 FROM appointment_status_logs WHERE "appointmentId" = $1 AND status = 'CANCELLED'`,
        [id],
      );
      expect(logs).toHaveLength(1);
      const audit = await e2e.dataSource.query(
        `SELECT 1 FROM audit_logs WHERE "tenantId" = $1 AND action = 'appointment.cancelled' AND entity_id = $2`,
        [owner.tenantId, id],
      );
      expect(audit.length).toBeGreaterThanOrEqual(1);

      const [row] = await resolutionsOf(id);
      expect(row).toMatchObject({
        resolution: 'CANCELLED',
        previous_status: 'CONFIRMED',
        resolved_by_id: owner.userId,
      });

      const list = await pendingList(owner.token).expect(200);
      expect(inPending(list.body, id)).toBeUndefined();
    });

    it('S13: a repeated cancel is idempotent — one cancellation, one resolution', async () => {
      const id = await pendingNotStarted();
      await resolve(owner.token, 'cancel', id).expect(200);
      const again = await resolve(owner.token, 'cancel', id).expect(200);
      expect(again.body.alreadyResolved).toBe(true);
      const cancellations = await e2e.dataSource.query(
        `SELECT 1 FROM appointment_cancellations WHERE "appointmentId" = $1`,
        [id],
      );
      expect(cancellations).toHaveLength(1);
      expect(await resolutionsOf(id)).toHaveLength(1);
      // And it can no longer be dismissed instead.
      const dismiss = await resolve(owner.token, 'dismiss', id).expect(409);
      expect(JSON.stringify(dismiss.body)).toContain('ALREADY_RESOLVED');
    });
  });

  describe('Ignore and hide', () => {
    it('S7+S9: hides the visit without touching its status, history or financial records', async () => {
      const id = await pendingNotCompleted();
      // Give the visit a real money trail first: the patient prepaid online
      // (a captured booking payment, the way a pending visit carries money —
      // counter "mark as paid" only exists for completed visits).
      await e2e.dataSource.query(
        `INSERT INTO payments ("tenantId", "appointmentId", amount, currency, status, paid_at, purpose)
         VALUES ($1, $2, 150, 'SAR', 'PAID', now(), 'BOOKING')`,
        [owner.tenantId, id],
      );
      await e2e.dataSource.query(
        `UPDATE appointments SET payment_status = 'PAID' WHERE id = $1`,
        [id],
      );
      const before = await financialSnapshot(id);
      expect(before.payments).toHaveLength(1);
      expect(before.appt[0].payment_status).toBe('PAID');

      const res = await resolve(owner.token, 'dismiss', id, {
        note: 'Handled on paper',
      }).expect(200);
      expect(res.body).toMatchObject({
        resolution: 'DISMISSED',
        appointmentStatus: 'IN_PROGRESS',
        alreadyResolved: false,
      });

      expect(await financialSnapshot(id)).toEqual(before);
      expect(await statusOf(id)).toBe(AppointmentStatus.IN_PROGRESS);
      const [row] = await resolutionsOf(id);
      expect(row).toMatchObject({
        resolution: 'DISMISSED',
        previous_status: 'IN_PROGRESS',
        resolved_by_id: owner.userId,
        note: 'Handled on paper',
      });
      expect(row.resolved_at).toBeTruthy();
      const audit = await e2e.dataSource.query(
        `SELECT "userId" AS actor FROM audit_logs WHERE "tenantId" = $1 AND action = 'queue.pending_dismissed' AND entity_id = $2`,
        [owner.tenantId, id],
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].actor).toBe(owner.userId);
    });

    it('S8: a dismissed visit does not come back after reloads, a new day or another sweep', async () => {
      const id = await pendingNotStarted();
      await resolve(owner.token, 'dismiss', id).expect(200);
      expect(
        inPending((await pendingList(owner.token).expect(200)).body, id),
      ).toBeUndefined();

      await endDay([id], 1); // another day passes, the sweep runs again
      for (let i = 0; i < 2; i++) {
        const list = await pendingList(owner.token).expect(200);
        expect(inPending(list.body, id)).toBeUndefined();
      }
      // The appointment itself still exists, untouched.
      expect(await statusOf(id)).toBe(AppointmentStatus.CONFIRMED);
    });

    it('S13: a repeated dismissal writes nothing new', async () => {
      const id = await pendingNotStarted();
      await resolve(owner.token, 'dismiss', id).expect(200);
      const again = await resolve(owner.token, 'dismiss', id).expect(200);
      expect(again.body.alreadyResolved).toBe(true);
      expect(await resolutionsOf(id)).toHaveLength(1);
      // A dismissed visit can no longer be cancelled from this screen.
      const cancel = await resolve(owner.token, 'cancel', id).expect(409);
      expect(JSON.stringify(cancel.body)).toContain('ALREADY_RESOLVED');
      expect(await statusOf(id)).toBe(AppointmentStatus.CONFIRMED);
    });
  });

  describe('concurrency (S14)', () => {
    it('10 concurrent dismissals → one resolution, every caller gets 200', async () => {
      const id = await pendingNotStarted();
      const results = await Promise.all(
        Array.from({ length: 10 }, () => resolve(owner.token, 'dismiss', id)),
      );
      expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
      expect(
        results.filter((r) => r.body.alreadyResolved === false),
      ).toHaveLength(1);
      expect(await resolutionsOf(id)).toHaveLength(1);
    });

    it('5 concurrent cancellations → one cancellation record, one resolution', async () => {
      const id = await pendingNotStarted();
      const results = await Promise.all(
        Array.from({ length: 5 }, () => resolve(owner.token, 'cancel', id)),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
      const cancellations = await e2e.dataSource.query(
        `SELECT 1 FROM appointment_cancellations WHERE "appointmentId" = $1`,
        [id],
      );
      expect(cancellations).toHaveLength(1);
      expect(await resolutionsOf(id)).toHaveLength(1);
      expect(await statusOf(id)).toBe(AppointmentStatus.CANCELLED);
    });

    it('a dismissal racing a cancellation → exactly one wins, the other is 409', async () => {
      const id = await pendingNotStarted();
      const [d, c] = await Promise.all([
        resolve(owner.token, 'dismiss', id),
        resolve(owner.token, 'cancel', id),
      ]);
      expect([d.status, c.status].sort()).toEqual([200, 409]);
      const rows = await resolutionsOf(id);
      expect(rows).toHaveLength(1);
      const status = await statusOf(id);
      if (rows[0].resolution === 'DISMISSED') {
        expect(status).toBe(AppointmentStatus.CONFIRMED);
      } else {
        expect(status).toBe(AppointmentStatus.CANCELLED);
      }
    });
  });

  describe('authorization + tenant isolation', () => {
    it('S11: doctors, nurses, receptionists and managers cannot resolve (403); nothing is written', async () => {
      const id = await pendingNotStarted();
      for (const tok of [
        doctorA.token,
        nurseToken,
        receptionistToken,
        managerToken,
      ]) {
        await resolve(tok, 'cancel', id).expect(403);
        await resolve(tok, 'dismiss', id).expect(403);
      }
      expect(await resolutionsOf(id)).toHaveLength(0);
      expect(await statusOf(id)).toBe(AppointmentStatus.CONFIRMED);
    });

    it('a doctor sees only their own pending visits; staff with tenant-wide read see all', async () => {
      const mine = await pendingNotStarted(doctorA);
      const theirs = await pendingNotStarted(doctorB);
      const doc = await pendingList(doctorA.token).expect(200);
      expect(doc.body.scope.staff).toBe('OWN');
      expect(inPending(doc.body, mine)).toBeDefined();
      expect(inPending(doc.body, theirs)).toBeUndefined();
      expect(await pendingCount(doctorA.token)).toBe(doc.body.total);

      const recept = await pendingList(receptionistToken).expect(200);
      expect(inPending(recept.body, mine)).toBeDefined();
      expect(inPending(recept.body, theirs)).toBeDefined();
    });

    it('S12: another clinic cannot see, dismiss or cancel our pending visits (404, nothing written)', async () => {
      const id = await pendingNotStarted();
      const theirList = await pendingList(foreign.token).expect(200);
      expect(inPending(theirList.body, id)).toBeUndefined();
      await resolve(foreign.token, 'dismiss', id).expect(404);
      await resolve(foreign.token, 'cancel', id).expect(404);
      expect(await resolutionsOf(id)).toHaveLength(0);
      expect(await statusOf(id)).toBe(AppointmentStatus.CONFIRMED);

      // …and their own pending visit is invisible to us.
      const theirs = await makeAppointment(foreignDoctor.staffId, {
        tenantId: foreign.tenantId,
        branch: foreignBranchId,
      });
      await e2e.dataSource.query(
        `INSERT INTO queue_entries ("tenantId","branchId","appointmentId","customerId","staffId","business_date","state","arrived_at")
         SELECT a."tenantId", a."branchId", a.id, a."customerId", a."staffId", $2::date, 'WAITING', now()
           FROM appointments a WHERE a.id = $1`,
        [theirs, TODAY],
      );
      await endDay([theirs]);
      expect(
        inPending((await pendingList(foreign.token).expect(200)).body, theirs),
      ).toBeDefined();
      expect(
        inPending((await pendingList(owner.token).expect(200)).body, theirs),
      ).toBeUndefined();
      await resolve(owner.token, 'dismiss', theirs).expect(404);
    });

    it('rejects bad input and anonymous callers', async () => {
      const id = await pendingNotStarted();
      await resolve(owner.token, 'dismiss', 'not-a-uuid').expect(400);
      await resolve(owner.token, 'dismiss', id, {
        note: 'x'.repeat(501),
      }).expect(400);
      await resolve(owner.token, 'cancel', randomUUID()).expect(404);
      await http()
        .post(`${API}/queue/pending/${id}/dismiss`)
        .send()
        .expect(401);
      await http().get(`${API}/queue/pending/count`).expect(401);
    });
  });

  describe('S15: the normal queue keeps working', () => {
    it('today: arrived → start → complete still runs on the board and nothing becomes pending', async () => {
      const id = await makeAppointment(doctorB.staffId);
      await attend(receptionistToken, 'arrived', id).expect(200);
      const board = await http()
        .get(`${API}/queue/day`)
        .query({ branchId })
        .set(...authHeader(owner.token))
        .expect(200);
      expect(
        board.body.data.find((r: any) => r.appointmentId === id),
      ).toMatchObject({ attendance: 'WAITING' });

      const entryId = await entryIdOf(id);
      await transition(doctorB.token, 'start', entryId).expect(200);
      await transition(doctorB.token, 'complete', entryId).expect(200);
      expect(await statusOf(id)).toBe(AppointmentStatus.COMPLETED);
      expect(
        inPending((await pendingList(owner.token).expect(200)).body, id),
      ).toBeUndefined();
    });
  });
});
