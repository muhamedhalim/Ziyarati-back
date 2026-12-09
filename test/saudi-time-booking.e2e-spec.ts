/**
 * Saudi time end to end — real Postgres, real HTTP (2026-12 incident: a patient
 * chose 13/12/2026 12:56 PM and the confirmation said 09:56 AM).
 *
 * Run this file with the TEST PROCESS in a foreign zone (e.g. TZ=America/New_York)
 * to prove the server's own zone never leaks into a booking: every expectation
 * below is a fixed instant or a Saudi wall-clock string.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
  type OwnerFixture,
  grantSystemRole,
} from './utils/whatsapp-e2e-app';
import { PHYSICIAN_PROFILE } from './utils/medical-profile';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Customer } from '../src/entities/CRM/Customer';
import { Service } from '../src/entities/Services/Service';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { StaffSchedule } from '../src/entities/Staff/StaffSchedule';
import { WorkingHour } from '../src/entities/Staff/WorkingHour';
import { User } from '../src/entities/Auth&RBAC/User';
import { AvailabilityService } from '../src/modules/scheduling/availability.service';
import { NotificationVariableResolver } from '../src/modules/notifications/notification-variable-resolver.service';
import { describeInstant } from '../src/modules/scheduling/timezone.util';
import { toolLocalAppointmentTimes } from '../src/modules/ai/tools/ai-tool-args';

const API = '/api/v1';
const DAY = '2031-05-14'; // a Wednesday, far from seeded data
const WEDNESDAY = 3;

describe('Saudi time booking lifecycle — 12:56 PM stays 12:56 PM everywhere (real Postgres)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let branchId: string;
  let customerId: string;
  let staffId: string;
  let serviceId: string;
  let apptId: string;

  const http = () => request(e2e.app.getHttpServer());
  const row = async (id: string) =>
    (
      await e2e.dataSource.query(
        `SELECT start_at, end_at, status, booked_timezone FROM appointments WHERE id = $1`,
        [id],
      )
    )[0];

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'saudi-time');
    const ds = e2e.dataSource;
    const s = randomUUID().slice(0, 8);
    const branch = await ds.getRepository(Branch).save(
      ds.getRepository(Branch).create({
        tenant: { id: owner.tenantId } as Tenant,
        name: `Olaya ${s}`,
        timezone: 'Asia/Riyadh',
        is_active: true,
      }),
    );
    branchId = branch.id;
    customerId = (
      await ds.getRepository(Customer).save(
        ds.getRepository(Customer).create({
          tenant: { id: owner.tenantId } as Tenant,
          full_name: `Patient ${s}`,
          phone: `+9665${s.slice(0, 8).replace(/\D/g, '1').padEnd(8, '1')}`,
        }),
      )
    ).id;
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: owner.tenantId } as Tenant,
        email: `doc-${s}@example.test`,
        full_name: `Dr ${s}`,
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, user.id, 'doctor');
    const staff = await ds.getRepository(StaffProfile).save(
      ds.getRepository(StaffProfile).create({
        public_slug: `stf-${s}`,
        tenant: { id: owner.tenantId } as Tenant,
        user: { id: user.id } as User,
        is_available_for_booking: true,
        ...PHYSICIAN_PROFILE,
      }),
    );
    staffId = staff.id;
    // 09:00–17:00 SAUDI time (the branch zone), stored as wall clock.
    for (const repo of [WorkingHour, StaffSchedule] as const) {
      await ds.getRepository(repo as never).save(
        ds.getRepository(repo as never).create({
          tenant: { id: owner.tenantId },
          branch: { id: branchId },
          ...(repo === StaffSchedule
            ? { staff: { id: staffId }, is_active: true }
            : { is_closed: false }),
          day_of_week: WEDNESDAY,
          start_time: '09:00',
          end_time: '17:00',
        } as never),
      );
    }
    serviceId = (
      await ds.getRepository(Service).save(
        ds.getRepository(Service).create({
          public_slug: `svc-${s}`,
          tenant: { id: owner.tenantId } as Tenant,
          name: `Consultation ${s}`,
          duration_minutes: 30,
          base_price: 100,
          is_active: true,
        }),
      )
    ).id;
  }, 120_000);

  afterAll(async () => {
    await e2e?.dataSource.query(
      `DELETE FROM appointments WHERE "tenantId" = $1`,
      [owner?.tenantId],
    );
    await e2e?.app.close();
  }, 30_000);

  it('books 12:56 PM (zone-less wall clock) as 09:56Z, ends 13:26, and reads back unchanged', async () => {
    const res = await http()
      .post(`${API}/appointments`)
      .set(...authHeader(owner.token))
      .send({
        branchId,
        customerId,
        staffId,
        startAt: `${DAY}T12:56`,
        serviceIds: [serviceId],
      });
    expect(res.status).toBe(201);
    apptId = res.body.id;

    const stored = await row(apptId);
    expect(new Date(stored.start_at).toISOString()).toBe(
      `${DAY}T09:56:00.000Z`,
    );
    expect(new Date(stored.end_at).toISOString()).toBe(`${DAY}T10:26:00.000Z`);
    expect(stored.booked_timezone).toBe('Asia/Riyadh');

    const got = await http()
      .get(`${API}/appointments/${apptId}`)
      .set(...authHeader(owner.token));
    expect(got.status).toBe(200);
    const startAt = got.body.startAt ?? got.body.start_at;
    expect(new Date(startAt).toISOString()).toBe(`${DAY}T09:56:00.000Z`);
    expect(describeInstant(startAt)!.display).toBe('14/05/2031 - 12:56 PM');

    // What a booking tool hands the model/patient (AI confirmation path).
    const t = toolLocalAppointmentTimes(
      stored.start_at,
      stored.end_at,
      'Asia/Riyadh',
    );
    expect([t.localDate, t.localStartTime12, t.localEndTime]).toEqual([
      '2031-05-14',
      '12:56 PM',
      '13:26',
    ]);
  });

  it('the same instant written with +03:00 is the same booking (no double conversion)', async () => {
    const dup = await http()
      .post(`${API}/appointments`)
      .set(...authHeader(owner.token))
      .send({
        branchId,
        customerId,
        staffId,
        startAt: `${DAY}T12:56:00+03:00`,
        serviceIds: [serviceId],
      });
    expect(dup.status).toBe(409);
  });

  it('availability slots are Saudi wall clock and exclude the booked 12:56–13:26', async () => {
    const { timezone, days } = await e2e.app
      .get(AvailabilityService)
      .rangeWindows(owner.tenantId, {
        branchId,
        staffId,
        fromDate: DAY,
        toDate: DAY,
        slotMinutes: 30,
      });
    expect(timezone).toBe('Asia/Riyadh');
    const local = days[0].windows.map(
      (w) => describeInstant(w.startTime)!.time,
    );
    expect(local[0]).toBe('09:00');
    expect(local).not.toContain('13:00');
    expect(local.every((hhmm) => hhmm >= '09:00' && hhmm < '17:00')).toBe(true);
  });

  it('the notification text says 12:56 pm', async () => {
    const res = await e2e.app.get(NotificationVariableResolver).resolve(
      owner.tenantId,
      {
        language: 'en_US',
        components: { components: [{ type: 'BODY', text: '{{1}} at {{2}}' }] },
        variable_mapping: { '1': 'appointment_date', '2': 'appointment_time' },
      } as never,
      {
        customer: { id: customerId, full_name: 'P' } as never,
        appointmentId: apptId,
        supplied: {},
      },
    );
    expect(String(res.variables['1'])).toMatch(/14 May 2031/);
    expect(String(res.variables['2']).toLowerCase()).toMatch(/12:56\s*pm/);
  });

  it('reschedules to 1:56 PM (zone-less) → 10:56Z, then cancel leaves the instant untouched', async () => {
    const moved = await http()
      .post(`${API}/appointments/${apptId}/reschedule`)
      .set(...authHeader(owner.token))
      .send({ newStartAt: `${DAY}T13:56` });
    expect(moved.status).toBe(200);
    let stored = await row(apptId);
    expect(new Date(stored.start_at).toISOString()).toBe(
      `${DAY}T10:56:00.000Z`,
    );
    expect(new Date(stored.end_at).toISOString()).toBe(`${DAY}T11:26:00.000Z`);

    const cancelled = await http()
      .post(`${API}/appointments/${apptId}/cancel`)
      .set(...authHeader(owner.token))
      .send({ reason: 'patient request' });
    expect(cancelled.status).toBe(200);
    stored = await row(apptId);
    expect(stored.status).toBe('CANCELLED');
    expect(new Date(stored.start_at).toISOString()).toBe(
      `${DAY}T10:56:00.000Z`,
    );
  });

  it('refuses to configure a branch off Saudi time through the API', async () => {
    const res = await http()
      .patch(`${API}/branches/${branchId}`)
      .set(...authHeader(owner.token))
      .send({ timezone: 'UTC' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/Asia\/Riyadh/);
  });
});
