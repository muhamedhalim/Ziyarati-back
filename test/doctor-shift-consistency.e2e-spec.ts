/**
 * A doctor's working shifts are the same everywhere — real Postgres, real HTTP.
 *
 * The dashboard's shift list, the dashboard's booking form, Ziyara Booking and
 * the assistants all read one engine. Regression: a doctor with ONE shift was
 * shown with two in Ziyara Booking (the shift cut by the branch's midday break,
 * and the marketplace inventing "morning"/"afternoon" blocks because the API
 * did not say which shift a time belongs to).
 *
 * Everything is written through the dashboard's own endpoints.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { PHYSICIAN_PROFILE, assignServices } from './utils/medical-profile';
import { nextPublicBookingWeekday } from './utils/public-booking-window';
import { AiToolDispatchService } from '../src/modules/ai/tools/ai-tool-dispatch.service';
import { AI_TOOL } from '../src/modules/ai/tools/ai-tools.constants';
import { FreeAccessOverrideService } from '../src/modules/subscription-billing/free-access-override.service';

const API = '/api/v1';
const DAY = 3; // Wednesday

describe('Doctor shifts — one source of truth', () => {
  let e2e: E2eApp;
  let a: Clinic;
  let b: Clinic;
  const date = nextPublicBookingWeekday(DAY, 3);

  interface Clinic extends OwnerFixture {
    serviceId: string;
    customerId: string;
  }
  interface Doctor {
    clinic: Clinic;
    branchId: string;
    staffId: string;
  }
  type Window = [string, string];

  const sql = (q: string, p: unknown[] = []) => e2e.dataSource.query(q, p);
  const insert = async (q: string, p: unknown[]): Promise<string> =>
    (await sql(`${q} RETURNING id`, p))[0].id as string;
  const api = (
    c: Clinic,
    method: 'get' | 'post' | 'put' | 'patch' | 'delete',
    path: string,
    body?: object,
  ) => {
    const req = request(e2e.app.getHttpServer())
      [method](`${API}${path}`)
      .set(...authHeader(c.token));
    return body ? req.send(body) : req;
  };

  /** 'HH:MM' Riyadh (UTC+3, no DST) on the test day → ISO instant, and back. */
  const at = (hhmm: string) =>
    new Date(`${date}T${hhmm}:00+03:00`).toISOString();
  const hhmm = (iso: string) =>
    new Date(new Date(iso).getTime() + 3 * 3_600_000)
      .toISOString()
      .slice(11, 16);

  async function makeClinic(label: string): Promise<Clinic> {
    const owner = await createOwnerFixture(e2e, label);
    await e2e.app.get(FreeAccessOverrideService).grant(owner.tenantId, {
      reason: label,
      durationDays: null,
    });
    await sql(
      `INSERT INTO tenant_settings (tenant_id, public_booking_enabled) VALUES ($1, true)
       ON CONFLICT (tenant_id) DO UPDATE SET public_booking_enabled = true`,
      [owner.tenantId],
    );
    return {
      ...owner,
      serviceId: await insert(
        `INSERT INTO services ("tenantId", public_slug, name, duration_minutes, base_price, is_active)
         VALUES ($1, $2, 'Consultation', 30, 100, true)`,
        [owner.tenantId, `svc-${randomUUID().slice(0, 8)}`],
      ),
      customerId: await insert(
        `INSERT INTO customers ("tenantId", full_name, phone) VALUES ($1, 'Patient', $2)`,
        [
          owner.tenantId,
          `+9665${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
        ],
      ),
    };
  }

  const addBranch = (c: Clinic) =>
    insert(
      `INSERT INTO branches ("tenantId", name, timezone, is_active)
       VALUES ($1, $2, 'Asia/Riyadh', true)`,
      [c.tenantId, `Branch ${randomUUID().slice(0, 6)}`],
    );

  /** A bookable doctor with NO shift yet, at a fresh branch with `hours`. */
  async function makeDoctor(c: Clinic, hours: Window[] = []): Promise<Doctor> {
    const branchId = await addBranch(c);
    for (const [startTime, endTime] of hours) {
      await api(c, 'post', '/working-hours', {
        branchId,
        dayOfWeek: DAY,
        startTime,
        endTime,
      }).expect(201);
    }
    const userId = await insert(
      `INSERT INTO users ("tenantId", email, full_name, is_active) VALUES ($1, $2, 'Dr Shift', true)`,
      [c.tenantId, `${randomUUID().slice(0, 12)}@example.test`],
    );
    const staffId = await insert(
      `INSERT INTO staff_profiles ("tenantId", user_id, public_slug, is_available_for_booking,
                                   is_medical_provider, professional_title)
       VALUES ($1, $2, $3, true, $4, $5)`,
      [
        c.tenantId,
        userId,
        `dr-${randomUUID().slice(0, 12)}`,
        PHYSICIAN_PROFILE.is_medical_provider,
        PHYSICIAN_PROFILE.professional_title,
      ],
    );
    await assignServices(e2e.dataSource, c.tenantId, staffId, [c.serviceId]);
    await api(c, 'put', `/staff/${staffId}/branches`, {
      branchIds: [branchId],
    }).expect((r) => expect(r.status).toBeLessThan(300));
    return { clinic: c, branchId, staffId };
  }

  const addShift = (d: Doctor, [startTime, endTime]: Window) =>
    api(d.clinic, 'post', `/staff/${d.staffId}/schedules`, {
      branchId: d.branchId,
      dayOfWeek: DAY,
      startTime,
      endTime,
      isActive: true,
    });
  const shiftPath = (d: Doctor, id: string) =>
    `/staff/${d.staffId}/schedules/${id}`;

  // ── What each surface says ───────────────────────────────────────────────

  const dashboardList = async (d: Doctor) => {
    const res = await api(
      d.clinic,
      'get',
      `/staff/${d.staffId}/schedules`,
    ).expect(200);
    return res.body as {
      id: string;
      start_time: string;
      is_active: boolean;
      bookable_windows: { start: string; end: string }[];
    }[];
  };
  const dashboardDay = async (d: Doctor) =>
    (
      await api(
        d.clinic,
        'get',
        `/scheduling/availability/windows?branchId=${d.branchId}&staffId=${d.staffId}&date=${date}`,
      ).expect(200)
    ).body as {
      available: boolean;
      reason?: string;
      shifts: {
        startTime: string;
        endTime: string;
        windows: { startTime: string; endTime: string }[];
      }[];
    };

  /** A Ziyara Booking visitor who has chosen this doctor and service. */
  const visitor = async (d: Doctor) => {
    const agent = request.agent(e2e.app.getHttpServer());
    const select = (step: string, body: object) =>
      agent.post(`${API}/public/booking/select/${step}`).send(body).expect(200);
    await select('clinic', { clinicId: d.clinic.tenantId });
    await select('branch', { branchId: d.branchId });
    await select('service', { serviceIds: [d.clinic.serviceId] });
    await select('doctor', { staffId: d.staffId });
    return agent;
  };
  const marketplaceDay = async (d: Doctor) => {
    const agent = await visitor(d);
    const res = await agent
      .get(`${API}/public/booking/availability?from=${date}&to=${date}`)
      .expect(200);
    return res.body as {
      slots: { startAt: string }[];
      shifts: {
        startAt: string;
        endAt: string;
        windows: { startAt: string; endAt: string }[];
      }[];
    };
  };
  const assistant = async (d: Doctor, name: string, args: object) =>
    (await e2e.app.get(AiToolDispatchService).execute(
      {
        tenantId: d.clinic.tenantId,
        aiConversationId: randomUUID(),
        actorUserId: d.clinic.userId,
        permissions: [],
      },
      { id: randomUUID(), name, arguments: JSON.stringify(args) },
    )) as Record<string, any>;

  /**
   * Asks every surface and requires the same answer. `expected` is one entry
   * per shift, each a list of its working windows.
   */
  async function expectEverywhere(d: Doctor, expected: Window[][]) {
    const [list, day, market, aiSchedule, aiTimes] = await Promise.all([
      dashboardList(d),
      dashboardDay(d),
      marketplaceDay(d),
      assistant(d, AI_TOOL.GET_DOCTOR_SCHEDULE, {
        branchId: d.branchId,
        staffId: d.staffId,
      }),
      assistant(d, AI_TOOL.CHECK_AVAILABILITY, {
        branchId: d.branchId,
        staffId: d.staffId,
        date,
        serviceIds: [d.clinic.serviceId],
      }),
    ]);

    const seen = {
      dashboardList: list
        .filter((s) => s.is_active && s.bookable_windows.length > 0)
        .map((s) => s.bookable_windows.map((w) => [w.start, w.end])),
      dashboardBooking: day.shifts.map((s) =>
        s.windows.map((w) => [hhmm(w.startTime), hhmm(w.endTime)]),
      ),
      ziyaraBooking: market.shifts.map((s) =>
        s.windows.map((w) => [hhmm(w.startAt), hhmm(w.endAt)]),
      ),
    };
    expect(seen).toEqual({
      dashboardList: expected,
      dashboardBooking: expected,
      ziyaraBooking: expected,
    });

    // The assistant names working hours per weekday, not per shift.
    const weekly = JSON.stringify(
      (aiSchedule.weekly ?? aiSchedule.schedule?.weekly ?? []).flatMap(
        (w: { hours: { start: string; end: string }[] }) =>
          w.hours.map((h) => [h.start, h.end]),
      ),
    );
    expect(weekly).toBe(JSON.stringify(expected.flat()));

    // Same offered start times, each one inside exactly one shift, none twice.
    const marketTimes = market.slots.map((s) => hhmm(s.startAt));
    const aiDays = (aiTimes.days ?? []) as {
      date: string;
      slots: { localTime: string }[];
    }[];
    expect(aiDays.flatMap((x) => x.slots.map((s) => s.localTime))).toEqual(
      marketTimes,
    );
    expect(new Set(marketTimes).size).toBe(marketTimes.length);
    for (const t of marketTimes) {
      expect(
        expected.filter((s) => s.some(([f, u]) => t >= f && t < u)),
      ).toHaveLength(1);
    }
    expect(marketTimes.length > 0).toBe(expected.length > 0);
  }

  beforeAll(async () => {
    e2e = await createE2eApp();
    [a, b] = [await makeClinic('shift-a'), await makeClinic('shift-b')];
  }, 120_000);

  afterAll(async () => {
    await e2e?.app.close();
  }, 30_000);

  // ── Display ──────────────────────────────────────────────────────────────

  it('one shift in ZiyaraTech is exactly one shift everywhere', async () => {
    const d = await makeDoctor(a, [['08:00', '22:00']]);
    await addShift(d, ['09:00', '17:00']).expect(201);
    await expectEverywhere(d, [[['09:00', '17:00']]]);
  }, 60_000);

  it('a branch that closes at midday does not turn one shift into two', async () => {
    const d = await makeDoctor(a, [
      ['09:00', '13:00'],
      ['16:00', '21:00'],
    ]);
    await addShift(d, ['09:00', '21:00']).expect(201);
    await expectEverywhere(d, [
      [
        ['09:00', '13:00'],
        ['16:00', '21:00'],
      ],
    ]);
  }, 60_000);

  it('touching branch windows do not cut the shift', async () => {
    const d = await makeDoctor(a, [
      ['09:00', '13:00'],
      ['13:00', '17:00'],
    ]);
    await addShift(d, ['09:00', '17:00']).expect(201);
    await expectEverywhere(d, [[['09:00', '17:00']]]);
  }, 60_000);

  it('two shifts are two, and follow an edit and a delete at once', async () => {
    const d = await makeDoctor(a, [['08:00', '22:00']]);
    const first = await addShift(d, ['09:00', '12:00']).expect(201);
    const second = await addShift(d, ['16:00', '20:00']).expect(201);
    await expectEverywhere(d, [[['09:00', '12:00']], [['16:00', '20:00']]]);

    await api(a, 'patch', shiftPath(d, second.body.id), {
      startTime: '17:00',
      endTime: '21:00',
    }).expect(200);
    await expectEverywhere(d, [[['09:00', '12:00']], [['17:00', '21:00']]]);

    await api(a, 'delete', shiftPath(d, first.body.id)).expect(204);
    await expectEverywhere(d, [[['17:00', '21:00']]]);

    // Without a shift the doctor leaves Ziyara Booking altogether: a visitor
    // cannot choose them, so there is no day left to compare.
    await api(a, 'delete', shiftPath(d, second.body.id)).expect(204);
    expect(await dashboardList(d)).toEqual([]);
    expect((await dashboardDay(d)).shifts).toEqual([]);
    const agent = request.agent(e2e.app.getHttpServer());
    await agent
      .post(`${API}/public/booking/select/clinic`)
      .send({ clinicId: a.tenantId })
      .expect(200);
    await agent
      .post(`${API}/public/booking/select/doctor`)
      .send({ staffId: d.staffId })
      .expect(422);
  }, 60_000);

  it('a one-off opening is the same on the dashboard and in Ziyara Booking, and leaves with its slot', async () => {
    const d = await makeDoctor(a, [['08:00', '22:00']]);
    await addShift(d, ['09:00', '12:00']).expect(201);
    const slot = {
      branchId: d.branchId,
      staffId: d.staffId,
      startTime: at('18:00'),
      endTime: at('20:00'),
    };
    const created = await api(a, 'post', '/scheduling/slots', slot).expect(201);
    // The same opening again used to be stored twice: deleting one left the other bookable.
    await api(a, 'post', '/scheduling/slots', slot).expect(409);

    const both = [[['09:00', '12:00']], [['18:00', '20:00']]];
    const read = async () => [
      (await dashboardDay(d)).shifts.map((s) =>
        s.windows.map((w) => [hhmm(w.startTime), hhmm(w.endTime)]),
      ),
      (await marketplaceDay(d)).shifts.map((s) =>
        s.windows.map((w) => [hhmm(w.startAt), hhmm(w.endAt)]),
      ),
    ];
    expect(await read()).toEqual([both, both]);

    await api(a, 'delete', `/scheduling/slots/${created.body.id}`).expect((r) =>
      expect(r.status).toBeLessThan(300),
    );
    await expectEverywhere(d, [[['09:00', '12:00']]]);
  }, 60_000);

  it('leave removes the day everywhere and returns with its deletion', async () => {
    const d = await makeDoctor(a, [['08:00', '22:00']]);
    await addShift(d, ['09:00', '12:00']).expect(201);
    const leave = await api(a, 'post', `/staff/${d.staffId}/time-off`, {
      startDate: date,
      endDate: date,
      reason: 'leave',
    }).expect(201);
    expect((await dashboardDay(d)).available).toBe(false);
    const closed = await marketplaceDay(d);
    expect([closed.slots, closed.shifts]).toEqual([[], []]);
    await api(
      a,
      'delete',
      `/staff/${d.staffId}/time-off/${leave.body.id}`,
    ).expect((r) => expect(r.status).toBeLessThan(300));
    await expectEverywhere(d, [[['09:00', '12:00']]]);
  }, 60_000);

  // ── Writes never duplicate or resurrect ──────────────────────────────────

  it('ten parallel creates of one shift store one shift', async () => {
    const d = await makeDoctor(a, [['08:00', '22:00']]);
    const res = await Promise.all(
      Array.from({ length: 10 }, () => addShift(d, ['09:00', '17:00'])),
    );
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    expect(res.filter((r) => r.status === 409)).toHaveLength(9);
    await expectEverywhere(d, [[['09:00', '17:00']]]);
  }, 60_000);

  it('a delete racing an edit never brings the shift back', async () => {
    const d = await makeDoctor(a, [['08:00', '22:00']]);
    for (let i = 0; i < 5; i += 1) {
      const { body } = await addShift(d, ['09:00', '17:00']).expect(201);
      const [edit, del] = await Promise.all([
        api(a, 'patch', shiftPath(d, body.id), { endTime: '18:00' }),
        api(a, 'delete', shiftPath(d, body.id)),
      ]);
      expect([200, 404]).toContain(edit.status);
      expect(del.status).toBe(204);
      expect(await dashboardList(d)).toEqual([]);
    }
  }, 60_000);

  it('parallel creates of one opening-hours row or one extra opening store one', async () => {
    const d = await makeDoctor(a);
    const many = (path: string, body: object) =>
      Promise.all(
        Array.from({ length: 6 }, () => api(a, 'post', path, body)),
      ).then((rs) => rs.map((r) => r.status).sort());
    const once = [201, 409, 409, 409, 409, 409];
    expect(
      await many('/working-hours', {
        branchId: d.branchId,
        dayOfWeek: DAY,
        startTime: '09:00',
        endTime: '17:00',
      }),
    ).toEqual(once);
    expect(
      await many('/scheduling/slots', {
        branchId: d.branchId,
        staffId: d.staffId,
        startTime: at('10:00'),
        endTime: at('11:00'),
      }),
    ).toEqual(once);
  }, 60_000);

  it('the weekly opening hours read is the rule booking applies', async () => {
    const d = await makeDoctor(a, [
      ['13:00', '17:00'],
      ['09:00', '13:00'],
    ]);
    const res = await api(
      a,
      'get',
      `/working-hours/weekly?branchId=${d.branchId}`,
    ).expect(200);
    expect(res.body).toHaveLength(7);
    expect(res.body[DAY]).toEqual({
      dayOfWeek: DAY,
      status: 'OPEN',
      hours: [{ start: '09:00', end: '17:00' }],
    });
    expect(res.body[0]).toEqual({ dayOfWeek: 0, status: 'CLOSED', hours: [] });
  });

  // ── Booking ──────────────────────────────────────────────────────────────

  const staffBooks = (d: Doctor, time: string) =>
    api(d.clinic, 'post', '/appointments', {
      branchId: d.branchId,
      customerId: d.clinic.customerId,
      staffId: d.staffId,
      startAt: at(time),
      serviceIds: [d.clinic.serviceId],
    });

  it.each(['08:30', '14:00', '20:45', '21:00'])(
    'nothing can be booked at %s, outside the working windows, from any channel',
    async (time) => {
      const d = await makeDoctor(a, [
        ['09:00', '13:00'],
        ['16:00', '21:00'],
      ]);
      await addShift(d, ['09:00', '21:00']).expect(201);

      const staff = await staffBooks(d, time);
      const patient = await (await visitor(d))
        .post(`${API}/public/booking/select/slot`)
        .send({ startAt: at(time) });
      const ai = await assistant(d, AI_TOOL.BOOK_APPOINTMENT, {
        branchId: d.branchId,
        staffId: d.staffId,
        customerId: a.customerId,
        startAt: at(time),
        serviceIds: [a.serviceId],
      });
      expect(staff.status).toBeGreaterThanOrEqual(400);
      expect(staff.status).toBeLessThan(500);
      expect(patient.status).toBeGreaterThanOrEqual(400);
      expect(patient.status).toBeLessThan(500);
      expect(ai.success).toBe(false);
      expect(
        (
          await sql(
            `SELECT count(*)::int AS n FROM appointments WHERE "staffId" = $1`,
            [d.staffId],
          )
        )[0].n,
      ).toBe(0);
    },
    60_000,
  );

  it('a booking takes its time from every channel; the shift stays one; a later shift change leaves the booking alone', async () => {
    const d = await makeDoctor(a, [['08:00', '22:00']]);
    const shift = await addShift(d, ['09:00', '17:00']).expect(201);
    const booked = await staffBooks(d, '12:00').expect(201);

    await expectEverywhere(d, [[['09:00', '17:00']]]);
    const times = (await marketplaceDay(d)).slots.map((s) => hhmm(s.startAt));
    expect(times).not.toContain('12:00');
    expect(times).toContain('12:30');

    await api(a, 'patch', shiftPath(d, shift.body.id), {
      startTime: '14:00',
    }).expect(200);
    await expectEverywhere(d, [[['14:00', '17:00']]]);
    const [row] = await sql(
      `SELECT start_at, status FROM appointments WHERE id = $1`,
      [booked.body.id],
    );
    expect(new Date(row.start_at).toISOString()).toBe(at('12:00'));
    expect(row.status).toBe(booked.body.status);
  }, 60_000);

  // ── Isolation ────────────────────────────────────────────────────────────

  it('a shift belongs to its branch, and stops with the branch assignment', async () => {
    const d = await makeDoctor(a, [['08:00', '22:00']]);
    await addShift(d, ['09:00', '12:00']).expect(201);
    const second = { ...d, branchId: await addBranch(a) };
    const assign = (branchIds: string[]) =>
      api(a, 'put', `/staff/${d.staffId}/branches`, { branchIds }).expect((r) =>
        expect(r.status).toBeLessThan(300),
      );
    await assign([d.branchId, second.branchId]);
    await addShift(second, ['15:00', '18:00']).expect(201);

    const windows = async (x: Doctor) =>
      (await dashboardDay(x)).shifts.map((s) => [
        hhmm(s.startTime),
        hhmm(s.endTime),
      ]);
    expect(await windows(d)).toEqual([['09:00', '12:00']]);
    expect(await windows(second)).toEqual([['15:00', '18:00']]);

    await assign([d.branchId]);
    expect(await windows(d)).toEqual([['09:00', '12:00']]);
    expect(await windows(second)).toEqual([]);
    const rows = await dashboardList(d);
    expect(rows.filter((r) => r.is_active)).toHaveLength(1);
    await expectEverywhere(d, [[['09:00', '12:00']]]);
  }, 60_000);

  it("another clinic can neither read nor change this clinic's shifts", async () => {
    const d = await makeDoctor(a, [['08:00', '22:00']]);
    const shift = await addShift(d, ['09:00', '12:00']).expect(201);
    const foreign: Doctor = { ...d, clinic: b };
    await api(b, 'get', `/staff/${d.staffId}/schedules`).expect(404);
    await api(
      b,
      'get',
      `/scheduling/availability/windows?branchId=${d.branchId}&staffId=${d.staffId}&date=${date}`,
    ).expect(404);
    await api(b, 'get', `/working-hours/weekly?branchId=${d.branchId}`).expect(
      404,
    );
    await api(b, 'patch', shiftPath(d, shift.body.id), {
      endTime: '20:00',
    }).expect(404);
    await api(b, 'delete', shiftPath(d, shift.body.id)).expect(404);
    for (const tool of [
      AI_TOOL.GET_DOCTOR_SCHEDULE,
      AI_TOOL.CHECK_AVAILABILITY,
    ]) {
      const res = await assistant(foreign, tool, {
        branchId: d.branchId,
        staffId: d.staffId,
        date,
      });
      expect(res.success).toBe(false);
    }
    await expectEverywhere(d, [[['09:00', '12:00']]]);
  }, 60_000);
});
