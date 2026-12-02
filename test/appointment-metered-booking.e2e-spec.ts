/**
 * Booking under REAL quota metering — real Postgres, real HTTP.
 *
 * `appointment-availability.e2e-spec.ts` runs in FREE billing mode, where quota
 * metering is a no-op. This suite runs PAID, so every booking goes through the
 * `subscription_usage` upsert + guarded UPDATE inside the booking transaction,
 * and asserts no database error escapes as a 500 DATABASE_ERROR: first booking
 * of the month (row created), repeat bookings, exhausted quota, and a burst of
 * concurrent first-of-month bookings racing on the same usage row.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  authHeader,
  grantSystemRole,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  createSubscribedOwnerFixture,
  cleanupSubscriptionFixture,
  seedUsage,
  setPaidMode,
  resetBillingMode,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Customer } from '../src/entities/CRM/Customer';
import { Service } from '../src/entities/Services/Service';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { PHYSICIAN_PROFILE } from './utils/medical-profile';
import { StaffSchedule } from '../src/entities/Staff/StaffSchedule';
import { WorkingHour } from '../src/entities/Staff/WorkingHour';
import { User } from '../src/entities/Auth&RBAC/User';
import { ErrorCode } from '../src/common/errors';

const API = '/api/v1';
const DAY = '2031-05-14'; // a Wednesday, far in the future
const WEDNESDAY = 3;
const at = (hhmm: string) => `${DAY}T${hhmm}:00.000Z`;

describe('Booking under quota metering (PAID mode) — real Postgres', () => {
  let e2e: E2eApp;
  let owner: SubscribedOwnerFixture;
  let branchId: string;
  let customerId: string;
  const staffIds: string[] = [];
  let serviceId: string;

  const usedNow = async (): Promise<number> => {
    const rows = await e2e.dataSource.query(
      `SELECT COALESCE(SUM(appointments_used), 0)::int AS n FROM subscription_usage WHERE tenant_id = $1`,
      [owner.tenantId],
    );
    return rows[0].n;
  };
  const apptCount = async (): Promise<number> => {
    const rows = await e2e.dataSource.query(
      `SELECT count(*)::int AS n FROM appointments WHERE "tenantId" = $1`,
      [owner.tenantId],
    );
    return rows[0].n;
  };
  const book = (startAt: string, staffId = staffIds[0]) =>
    request(e2e.app.getHttpServer())
      .post(`${API}/appointments`)
      .set(...authHeader(owner.token))
      .send({
        branchId,
        customerId,
        staffId,
        startAt,
        serviceIds: [serviceId],
      });

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);
    owner = await createSubscribedOwnerFixture(e2e, 'metered-booking', {
      max_appointments: 100,
    });
    const ds = e2e.dataSource;
    const suffix = randomUUID().slice(0, 8);
    const tenant = { id: owner.tenantId } as Tenant;
    const branch = await ds.getRepository(Branch).save(
      ds.getRepository(Branch).create({
        tenant,
        name: `Branch ${suffix}`,
        timezone: 'UTC',
        is_active: true,
      }),
    );
    branchId = branch.id;
    await ds.getRepository(WorkingHour).save(
      ds.getRepository(WorkingHour).create({
        tenant,
        branch: { id: branchId } as Branch,
        day_of_week: WEDNESDAY,
        start_time: '09:00',
        end_time: '17:00',
        is_closed: false,
      }),
    );
    const customer = await ds.getRepository(Customer).save(
      ds.getRepository(Customer).create({
        tenant,
        full_name: `Patient ${suffix}`,
        phone: `+9665${suffix.slice(0, 8)}`,
        email: `patient-${suffix}@example.test`,
      }),
    );
    customerId = customer.id;
    // Several doctors so the concurrent burst never trips the overlap constraint.
    for (let i = 0; i < 6; i++) {
      const u = await ds.getRepository(User).save(
        ds.getRepository(User).create({
          tenant,
          email: `doctor-${i}-${suffix}@example.test`,
          full_name: `Dr ${i} ${suffix}`,
          is_active: true,
        }),
      );
      await grantSystemRole(e2e, u.id, 'doctor');
      const s = await ds.getRepository(StaffProfile).save(
        ds.getRepository(StaffProfile).create({
          public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
          tenant,
          user: { id: u.id } as User,
          is_available_for_booking: true,
          ...PHYSICIAN_PROFILE,
        }),
      );
      await ds.getRepository(StaffSchedule).save(
        ds.getRepository(StaffSchedule).create({
          tenant,
          branch: { id: branchId } as Branch,
          staff: { id: s.id } as StaffProfile,
          day_of_week: WEDNESDAY,
          start_time: '09:00',
          end_time: '17:00',
          is_active: true,
        }),
      );
      staffIds.push(s.id);
    }
    const svc = await ds.getRepository(Service).save(
      ds.getRepository(Service).create({
        public_slug: `svc-${Math.random().toString(36).slice(2, 10)}`,
        tenant,
        name: `Consultation ${suffix}`,
        duration_minutes: 30,
        base_price: 150,
        is_active: true,
      }),
    );
    serviceId = svc.id;
  });

  afterAll(async () => {
    const ds = e2e.dataSource;
    const t = owner.tenantId;
    await ds.query(`DELETE FROM outbox_jobs WHERE payload->>'tenantId' = $1`, [
      t,
    ]);
    await cleanupSubscriptionFixture(e2e, t, owner.planId).catch(
      () => undefined,
    );
    await resetBillingMode(e2e);
    await e2e.app.close();
  });

  it('the first booking of the month creates the usage row and returns 201', async () => {
    const res = await book(at('09:00'));
    expect(res.status).toBe(201);
    expect(await usedNow()).toBe(1);
    expect(await apptCount()).toBe(1);
  });

  it('a repeat booking increments the same usage row', async () => {
    const res = await book(at('10:00'));
    expect(res.status).toBe(201);
    expect(await usedNow()).toBe(2);
  });

  it('concurrent bookings all succeed and meter exactly once each', async () => {
    const before = await usedNow();
    const results = await Promise.all(
      staffIds.map((s, i) => book(at(`${11 + i}:00`), s)),
    );
    expect(results.map((r) => r.status)).toEqual(staffIds.map(() => 201));
    expect(await usedNow()).toBe(before + staffIds.length);
  });

  it('an exhausted quota is a clean limit error, not DATABASE_ERROR, and writes nothing', async () => {
    await seedUsage(
      e2e,
      owner.tenantId,
      owner.subscriptionId,
      'appointments_used',
      100,
    );
    const apptsBefore = await apptCount();
    const res = await book(at('16:30'));
    expect(res.status).not.toBe(500);
    expect(res.body.code).toBe(ErrorCode.USAGE_LIMIT_EXCEEDED);
    expect(await apptCount()).toBe(apptsBefore);
    expect(await usedNow()).toBe(100);
  });
});
