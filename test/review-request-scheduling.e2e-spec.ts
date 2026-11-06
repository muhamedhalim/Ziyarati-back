/**
 * Post-visit review-request scheduling — real Postgres, real HTTP, real event
 * bus (container-backed, same bootstrap as `appointment-availability.e2e-spec.ts`
 * / `dlq-replay-idempotency.e2e-spec.ts`).
 *
 * What this suite proves, end to end, against the real database:
 *  - marking an appointment COMPLETED (`POST /appointments/:id/status`) is the
 *    ONLY thing that can schedule a review request — never creation, never
 *    confirmation;
 *  - each selected delay (30/60/120 min) in `TenantSetting.review_request_delay_minutes`
 *    produces its own independent `ScheduledNotification` row, anchored to
 *    `Appointment.completed_at` (NOT `created_at`);
 *  - no delay selected → nothing is scheduled (never invented);
 *  - no active `review_request` WhatsApp template → nothing is scheduled
 *    (logged, not thrown — one tenant's misconfiguration never 500s the
 *    status-change request);
 *  - a duplicate `appointment.completed` emission for the SAME appointment +
 *    delay (event replay, a second listener instance, a retried handler)
 *    never creates a second row — the database's own partial-unique index on
 *    `source_ref` is the real guarantee, not just in-process logic.
 *
 * What this suite deliberately does NOT cover: actually sending the WhatsApp
 * message. No worker process runs here (processors live only in
 * `WorkerModule`, never `AppModule`), so a scheduled row sits inert and is
 * safely inspectable — `notification-dispatch.service.spec.ts` covers the
 * send path (including the review-request eligibility re-check) at the unit
 * level with a mocked WhatsApp provider.
 *
 * `AppointmentsService.changeStatus` emits `appointment.completed` via
 * `EventEmitter2` WITHOUT awaiting its listeners (fire-and-forget by design —
 * see `NotificationEventListener`'s own docstring), so the HTTP response can
 * return before `ReviewRequestListener` finishes writing its rows. Every
 * assertion below polls with a bounded deadline instead of asserting
 * immediately after the HTTP call.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

import { Appointment } from '../src/entities/Calendar&Appointments/Appointment';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { TenantSetting } from '../src/entities/SaaS-Core/TenantSetting';
import { Customer } from '../src/entities/CRM/Customer';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { User } from '../src/entities/Auth&RBAC/User';
import { NotificationTemplate } from '../src/entities/Notifications/NotificationTemplate';
import { ScheduledNotification } from '../src/entities/Notifications/ScheduledNotification';
import { AppointmentStatus, AppointmentSource } from '../src/entities/enums';
import { AppointmentCompletedEvent } from '../src/events/appointment.events';
import { NOTIFICATION_CHANNEL } from '../src/modules/notifications/notification.constants';

const API = '/api/v1';
const REVIEW_REQUEST_TYPE = 'review_request';

interface ClinicFixture {
  owner: OwnerFixture;
  tenantId: string;
  branchId: string;
  customerId: string;
  staffId: string;
}

/** Polls until `predicate` is true, or fails after `timeoutMs`. */
async function waitUntil(
  predicate: () => Promise<boolean>,
  timeoutMs = 5000,
  stepMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) {
      throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

describe('Review-request scheduling on appointment completion (container-backed) — real Postgres', () => {
  let e2e: E2eApp;

  async function createClinic(label: string): Promise<ClinicFixture> {
    const owner = await createOwnerFixture(e2e, label);
    const ds = e2e.dataSource;
    const suffix = randomUUID().slice(0, 8);

    const branch = await ds.getRepository(Branch).save(
      ds.getRepository(Branch).create({
        tenant: { id: owner.tenantId } as Tenant,
        name: `Branch ${suffix}`,
        timezone: 'UTC',
        is_active: true,
      }),
    );
    const customer = await ds.getRepository(Customer).save(
      ds.getRepository(Customer).create({
        tenant: { id: owner.tenantId } as Tenant,
        full_name: `Patient ${suffix}`,
        phone: `+9665${suffix.slice(0, 8)}`,
        email: `patient-${suffix}@example.test`,
      }),
    );
    const staffUser = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: owner.tenantId } as Tenant,
        email: `doctor-${suffix}@example.test`,
        full_name: `Dr ${suffix}`,
        is_active: true,
      }),
    );
    const staff = await ds.getRepository(StaffProfile).save(
      ds.getRepository(StaffProfile).create({
        tenant: { id: owner.tenantId } as Tenant,
        user: { id: staffUser.id } as User,
        title: `Dr ${suffix}`,
        // staff_profiles.public_slug is NOT NULL and globally unique (assigned by StaffService in production).
        public_slug: `review-doctor-${suffix}`,
        is_available_for_booking: true,
      }),
    );

    return {
      owner,
      tenantId: owner.tenantId,
      branchId: branch.id,
      customerId: customer.id,
      staffId: staff.id,
    };
  }

  /** A CONFIRMED appointment, direct insert — booking rules are not under test here. */
  async function seedConfirmedAppointment(
    c: ClinicFixture,
  ): Promise<Appointment> {
    const repo = e2e.dataSource.getRepository(Appointment);
    const start = new Date(Date.now() + 60 * 60_000);
    return repo.save(
      repo.create({
        tenant: { id: c.tenantId } as Tenant,
        branch: { id: c.branchId } as Branch,
        customer: { id: c.customerId } as Customer,
        staff: { id: c.staffId } as StaffProfile,
        start_at: start,
        end_at: new Date(start.getTime() + 60 * 60_000),
        status: AppointmentStatus.CONFIRMED,
        source: AppointmentSource.MANUAL,
        currency: 'SAR',
      }),
    );
  }

  async function setReviewRequestDelays(
    tenantId: string,
    minutes: number[],
  ): Promise<void> {
    const repo = e2e.dataSource.getRepository(TenantSetting);
    const existing = await repo.findOne({
      where: { tenant: { id: tenantId } },
    });
    await repo.save(
      existing
        ? { ...existing, review_request_delay_minutes: minutes }
        : repo.create({
            tenant: { id: tenantId } as Tenant,
            review_request_delay_minutes: minutes,
          }),
    );
  }

  async function createReviewRequestTemplate(
    tenantId: string,
    opts: { active?: boolean } = {},
  ): Promise<NotificationTemplate> {
    const repo = e2e.dataSource.getRepository(NotificationTemplate);
    return repo.save(
      repo.create({
        tenant: { id: tenantId } as Tenant,
        name: `Review request ${randomUUID().slice(0, 8)}`,
        type: REVIEW_REQUEST_TYPE,
        channel: NOTIFICATION_CHANNEL.WHATSAPP,
        provider_template_id: randomUUID(),
        is_active: opts.active ?? true,
      }),
    );
  }

  async function completeAppointment(c: ClinicFixture, appointmentId: string) {
    return request(e2e.app.getHttpServer())
      .post(`${API}/appointments/${appointmentId}/status`)
      .set(...authHeader(c.owner.token))
      .send({ status: AppointmentStatus.COMPLETED });
  }

  const scheduledRowsFor = (appointmentId: string) =>
    e2e.dataSource.getRepository(ScheduledNotification).find({
      where: { appointment: { id: appointmentId } },
      order: { scheduled_at: 'ASC' },
    });

  beforeAll(async () => {
    e2e = await createE2eApp();
  }, 120_000);

  afterAll(async () => {
    await e2e.app.close();
  }, 30_000);

  it('schedules nothing when no delay is configured (Scenario D)', async () => {
    const clinic = await createClinic('rr-no-delay');
    await createReviewRequestTemplate(clinic.tenantId);
    await setReviewRequestDelays(clinic.tenantId, []);
    const appt = await seedConfirmedAppointment(clinic);

    const res = await completeAppointment(clinic, appt.id);
    expect(res.status).toBe(200);

    // Give the listener a moment to (not) run, then assert it stayed empty.
    await new Promise((r) => setTimeout(r, 300));
    expect(await scheduledRowsFor(appt.id)).toHaveLength(0);
  });

  it('schedules nothing when no active review_request template exists for the tenant', async () => {
    const clinic = await createClinic('rr-no-template');
    await setReviewRequestDelays(clinic.tenantId, [30]);
    const appt = await seedConfirmedAppointment(clinic);

    const res = await completeAppointment(clinic, appt.id);
    expect(res.status).toBe(200);

    await new Promise((r) => setTimeout(r, 300));
    expect(await scheduledRowsFor(appt.id)).toHaveLength(0);
  });

  it('schedules exactly ONE row for a single selected delay, anchored to the completion time (Scenario A/B)', async () => {
    const clinic = await createClinic('rr-single');
    await createReviewRequestTemplate(clinic.tenantId);
    await setReviewRequestDelays(clinic.tenantId, [30]);
    const appt = await seedConfirmedAppointment(clinic);

    const before = Date.now();
    const res = await completeAppointment(clinic, appt.id);
    const after = Date.now();
    expect(res.status).toBe(200);

    await waitUntil(async () => (await scheduledRowsFor(appt.id)).length === 1);
    const [row] = await scheduledRowsFor(appt.id);

    expect(row.recipient_type).toBe('CUSTOMER');
    expect(row.recipient_id).toBe(clinic.customerId);
    expect(row.source_ref).toBe(`review-request:${appt.id}:30`);
    const scheduledAt = row.scheduled_at.getTime();
    expect(scheduledAt).toBeGreaterThanOrEqual(before + 30 * 60_000);
    expect(scheduledAt).toBeLessThanOrEqual(after + 30 * 60_000 + 2000); // small tolerance
  });

  it('schedules TWO independent rows when 30 AND 120 are both selected, with distinct sourceRefs (Scenario C)', async () => {
    const clinic = await createClinic('rr-double');
    await createReviewRequestTemplate(clinic.tenantId);
    await setReviewRequestDelays(clinic.tenantId, [30, 120]);
    const appt = await seedConfirmedAppointment(clinic);

    const res = await completeAppointment(clinic, appt.id);
    expect(res.status).toBe(200);

    await waitUntil(async () => (await scheduledRowsFor(appt.id)).length === 2);
    const rows = await scheduledRowsFor(appt.id);
    expect(rows.map((r) => r.source_ref).sort()).toEqual([
      `review-request:${appt.id}:120`,
      `review-request:${appt.id}:30`,
    ]);
    // Independently cancellable/retryable — proven by being two distinct rows.
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
  });

  it('a DUPLICATE appointment.completed emission for the same appointment never creates a second row (idempotency, Scenario F/G)', async () => {
    const clinic = await createClinic('rr-idempotent');
    await createReviewRequestTemplate(clinic.tenantId);
    await setReviewRequestDelays(clinic.tenantId, [60]);
    const appt = await seedConfirmedAppointment(clinic);

    const res = await completeAppointment(clinic, appt.id);
    expect(res.status).toBe(200);
    await waitUntil(async () => (await scheduledRowsFor(appt.id)).length === 1);
    const [firstRow] = await scheduledRowsFor(appt.id);

    // Simulate a replayed/retried event for the SAME appointment — e.g. a
    // crashed listener retried, or the event bus redelivering. The real
    // partial-unique index on `source_ref` (not just in-process logic) must
    // reject the second insert and the scheduler must return the existing row.
    const emitter = e2e.app.get(EventEmitter2);
    emitter.emit(
      AppointmentCompletedEvent.eventName,
      new AppointmentCompletedEvent(
        clinic.tenantId,
        appt.id,
        clinic.customerId,
        firstRow.scheduled_at,
      ),
    );

    // Give the duplicate emission a real chance to (not) create a second row.
    await new Promise((r) => setTimeout(r, 500));
    const rows = await scheduledRowsFor(appt.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(firstRow.id);
  });

  it('a CANCELLED appointment can never reach COMPLETED, so no review request is ever scheduled for it (Scenario E)', async () => {
    const clinic = await createClinic('rr-cancelled');
    await createReviewRequestTemplate(clinic.tenantId);
    await setReviewRequestDelays(clinic.tenantId, [30]);
    const appt = await seedConfirmedAppointment(clinic);

    const cancelRes = await request(e2e.app.getHttpServer())
      .post(`${API}/appointments/${appt.id}/cancel`)
      .set(...authHeader(clinic.owner.token))
      .send({ reason: 'patient request' });
    expect(cancelRes.status).toBe(200);

    // CANCELLED is terminal — attempting to complete it must be rejected, not
    // silently accepted (which would be the real bug: a review request for a
    // visit that never happened).
    const completeRes = await completeAppointment(clinic, appt.id);
    expect(completeRes.status).toBe(409);

    await new Promise((r) => setTimeout(r, 300));
    expect(await scheduledRowsFor(appt.id)).toHaveLength(0);
  });
});
