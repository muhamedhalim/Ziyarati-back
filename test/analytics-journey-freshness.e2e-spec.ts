/**
 * Patient Journey freshness (2026-12-17 audit) — real HTTP, real Postgres,
 * real Redis analytics cache.
 *
 * Before: the journey aggregate sat in the `dashboard` cache namespace, which
 * only `appointment.completed` and payment events dropped — a check-in or a
 * "Start consultation" changed nothing on the page for up to the cache TTL —
 * and the routes sent `Cache-Control: max-age=30` on top. "Start consultation"
 * clicked on the appointment page also left the queue entry WAITING, so the
 * wait was never measured.
 *
 * The first test proves the cache is genuinely ON here (a row written behind
 * the app's back is NOT visible), so the later "visible at once" assertions
 * are about invalidation, not about a disabled cache.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Customer } from '../src/entities/CRM/Customer';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { User } from '../src/entities/Auth&RBAC/User';
import { Appointment } from '../src/entities/Calendar&Appointments/Appointment';
import { QueueEntry } from '../src/entities/Calendar&Appointments/QueueEntry';
import {
  AppointmentPaymentStatus,
  AppointmentSource,
  AppointmentStatus,
  QueueState,
} from '../src/entities/enums';

const API = '/api/v1';
const DAY = '2032-05-03';

describe('Patient Journey — figures follow queue actions on the next read', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let branchId: string;
  let staffId: string;
  let customerId: string;
  let slotIndex = 0;

  const summary = async () => {
    const res = await request(e2e.app.getHttpServer())
      .get(`${API}/analytics/journey/summary?from=${DAY}&to=${DAY}`)
      .set(...authHeader(owner.token))
      .expect(200);
    return {
      body: (res.body.data ?? res.body) as {
        counts: { booked: number; arrived: number; inProgress: number };
        stages: { key: string; count: number | null; tracked: boolean }[];
        kpis: { waitToStart: { n: number } };
      },
      cacheControl: String(res.headers['cache-control'] ?? ''),
    };
  };
  const stage = (s: Awaited<ReturnType<typeof summary>>['body'], k: string) =>
    s.stages.find((x) => x.key === k);

  async function appointment(): Promise<string> {
    const i = slotIndex++;
    const start = new Date(`${DAY}T06:00:00.000Z`);
    start.setUTCMinutes(i * 30);
    const repo = e2e.dataSource.getRepository(Appointment);
    const saved = await repo.save(
      repo.create({
        tenant: { id: owner.tenantId } as Tenant,
        branch: { id: branchId } as Branch,
        customer: { id: customerId } as Customer,
        staff: { id: staffId } as StaffProfile,
        start_at: start,
        end_at: new Date(start.getTime() + 20 * 60_000),
        status: AppointmentStatus.CONFIRMED,
        payment_status: AppointmentPaymentStatus.PAID,
        currency: 'SAR',
        source: AppointmentSource.MANUAL,
      }),
    );
    return saved.id;
  }

  const checkIn = (appointmentId: string) =>
    request(e2e.app.getHttpServer())
      .post(`${API}/queue/check-in`)
      .set(...authHeader(owner.token))
      .send({ appointmentId });

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'journey-fresh');
    const t = { id: owner.tenantId } as Tenant;
    const branch = await e2e.dataSource
      .getRepository(Branch)
      .save(
        e2e.dataSource
          .getRepository(Branch)
          .create({ tenant: t, name: 'Main', timezone: 'Asia/Riyadh' }),
      );
    branchId = branch.id;
    const person = await e2e.dataSource.getRepository(User).save(
      e2e.dataSource.getRepository(User).create({
        tenant: t,
        email: `fresh-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'Dr Fresh',
        is_active: true,
      }),
    );
    staffId = (
      await e2e.dataSource.getRepository(StaffProfile).save(
        e2e.dataSource.getRepository(StaffProfile).create({
          public_slug: `fresh-${randomUUID().slice(0, 8)}`,
          user: { id: person.id } as User,
          tenant: t,
        }),
      )
    ).id;
    customerId = (
      await e2e.dataSource.getRepository(Customer).save(
        e2e.dataSource.getRepository(Customer).create({
          tenant: t,
          full_name: 'Fresh Patient',
          phone: '+966500009876',
        }),
      )
    ).id;
  });

  afterAll(async () => {
    await cleanupTenant(e2e, owner.tenantId);
    await e2e.app.close();
  });

  it('is never browser-cached, and the server cache is really on (a write behind the app is not seen)', async () => {
    await appointment();
    const first = await summary();
    expect(first.cacheControl).not.toMatch(/max-age=[1-9]/);
    expect(first.body.counts.booked).toBe(1);

    await appointment(); // direct DB write: no event, so no invalidation
    expect((await summary()).body.counts.booked).toBe(1);
  });

  it('a check-in shows on the very next read', async () => {
    const before = (await summary()).body;
    const id = await appointment();
    const res = await checkIn(id);
    expect(res.status).toBe(201);

    const after = (await summary()).body;
    expect(after.counts.arrived).toBe(before.counts.arrived + 1);
    // The cache was rebuilt: the earlier direct writes are now counted too.
    expect(after.counts.booked).toBe(3);
  });

  it('Start on the appointment page ends the wait once: queue entry IN_CONSULTATION, figure updated at once', async () => {
    const id = await appointment();
    expect((await checkIn(id)).status).toBe(201);
    const before = (await summary()).body;

    await request(e2e.app.getHttpServer())
      .post(`${API}/appointments/${id}/status`)
      .set(...authHeader(owner.token))
      .send({ status: AppointmentStatus.IN_PROGRESS })
      .expect(200);

    const entries = await e2e.dataSource.getRepository(QueueEntry).find({
      where: { appointment: { id } },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].state).toBe(QueueState.IN_CONSULTATION);
    expect(entries[0].started_at).toBeInstanceOf(Date);
    const startedAt = entries[0].started_at!.getTime();

    const after = (await summary()).body;
    expect(after.counts.inProgress).toBe(before.counts.inProgress + 1);
    expect(stage(after, 'WAIT_FOR_CALL')?.count).toBe(
      (stage(before, 'WAIT_FOR_CALL')?.count ?? 0) + 1,
    );
    expect(after.kpis.waitToStart.n).toBe(before.kpis.waitToStart.n + 1);
    expect(stage(after, 'CALL_TO_START')?.tracked).toBe(false);

    // The queue's own Start can no longer claim it — no second stamp.
    await request(e2e.app.getHttpServer())
      .post(`${API}/queue/${entries[0].id}/start`)
      .set(...authHeader(owner.token))
      .expect(409);
    const again = await e2e.dataSource
      .getRepository(QueueEntry)
      .findOneByOrFail({ id: entries[0].id });
    expect(again.started_at!.getTime()).toBe(startedAt);
  });
});
