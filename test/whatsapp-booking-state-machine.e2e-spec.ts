/**
 * The WhatsApp booking state machine against REAL Postgres, through the real
 * dispatcher, the real catalog / roster SQL, the real availability engine and
 * the real `AppointmentsService.create`.
 *
 * Covers the mandatory behaviours of the WhatsApp booking flow:
 *  - the ten steps in order, none skippable;
 *  - main categories first, then ONLY that category's services;
 *  - ONLY the doctors configured for the chosen service at the chosen branch;
 *  - confinement to the WhatsApp number's own clinic and to the chosen branch;
 *  - everything after a changed branch is reset;
 *  - no booking of a taken slot, no booking without a reviewed + confirmed draft;
 *  - a WhatsApp booking is ONE `appointments` row that both the Appointments
 *    list (`AppointmentsService.findAll`) and the queue board
 *    (`PatientQueueService.day`) read — no parallel record;
 *  - a repeated confirmation never books twice.
 *
 * Like `whatsapp-ai-booking.e2e-spec.ts`, the model's own tool-calling loop is
 * out of scope: the dispatcher is driven directly with the calls a model makes.
 */
import { giveIdentity } from './utils/patient-identity';
import { randomUUID } from 'node:crypto';

import { createE2eApp, cleanupTenant, type E2eApp } from './utils/whatsapp-e2e-app';
import { AiToolDispatchService, type ToolContext } from '../src/modules/ai/tools/ai-tool-dispatch.service';
import { AI_TOOL } from '../src/modules/ai/tools/ai-tools.constants';
import { AI_WHATSAPP_BOOKING_TOOL as T } from '../src/modules/ai/tools/ai-whatsapp-booking-tools.constants';
import { WhatsappBotActorService } from '../src/modules/whatsapp/whatsapp-bot-actor.service';
import { CustomerService } from '../src/modules/crm/customer.service';
import { AppointmentsService } from '../src/modules/appointment/appointment.service';
import { PatientQueueService } from '../src/modules/patient-queue/patient-queue.service';
import { FreeAccessOverrideService } from '../src/modules/subscription-billing/free-access-override.service';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { TenantSetting } from '../src/entities/SaaS-Core/TenantSetting';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Service } from '../src/entities/Services/Service';
import { ServiceCategory } from '../src/entities/Services/ServiceCategory';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { StaffSchedule } from '../src/entities/Staff/StaffSchedule';
import { StaffService as StaffServiceLink } from '../src/entities/Staff/StaffService';
import { StaffServiceCategory } from '../src/entities/Staff/StaffServiceCategory';
import { User } from '../src/entities/Auth&RBAC/User';
import { AiConversation } from '../src/entities/AI Agent/AiConversation';
import { PHYSICIAN_PROFILE } from './utils/medical-profile';
import {
  AppointmentSource,
  AppointmentStatus,
  TenantApprovalStatus,
} from '../src/entities/enums';
import { PERMISSION } from '../src/rbac/rbac.constants';
import type { AuthenticatedUser } from '../src/modules/auth/interfaces/authenticated-user.interface';

const SUITE = `wsm-${randomUUID().slice(0, 8)}`;

interface ClinicFixture {
  tenantId: string;
  main: string;
  north: string;
  dental: string;
  derma: string;
  cleaning: string;
  laser: string;
  checkup: string;
  omar: string;
  sara: string;
}

type Result = Record<string, any>;

describe('WhatsApp booking state machine — real Postgres', () => {
  let e2e: E2eApp;
  let tools: AiToolDispatchService;
  let appointments: AppointmentsService;
  let queue: PatientQueueService;
  let customers: CustomerService;
  let bot: AuthenticatedUser;

  let A: ClinicFixture;
  let B: ClinicFixture;
  let patientId: string;
  let otherPatientId: string;
  const tenantIds: string[] = [];

  /** A staff reader with tenant-wide appointment access — what the Appointments page and the queue use. */
  const reader = () => ({ id: randomUUID(), permissions: [PERMISSION.APPOINTMENTS_READ] });

  async function makeClinic(label: string): Promise<ClinicFixture> {
    const ds = e2e.dataSource;
    const tenant = await ds.getRepository(Tenant).save(
      ds.getRepository(Tenant).create({
        name: `E2E ${label} ${SUITE}`,
        slug: `e2e-${label}-${SUITE}`,
        contact_email: `${label}-${SUITE}@example.test`,
        approval_status: TenantApprovalStatus.APPROVED,
        is_active: true,
      }),
    );
    tenantIds.push(tenant.id);
    await e2e.app.get(FreeAccessOverrideService).grant(tenant.id, {
      reason: `e2e ${SUITE}`,
      durationDays: null,
    });
    await ds.getRepository(TenantSetting).save(
      ds.getRepository(TenantSetting).create({
        tenant: { id: tenant.id } as Tenant,
        payment_required: false,
      }),
    );

    const mkBranch = (name: string) =>
      ds.getRepository(Branch).save(
        ds.getRepository(Branch).create({
          tenant: { id: tenant.id } as Tenant,
          name: `${label} ${name}`,
          address: `1 ${name} Street`,
          is_active: true,
          timezone: 'Asia/Riyadh',
        }),
      );
    const main = await mkBranch('Main');
    const north = await mkBranch('North');

    const mkCategory = (name: string, parentId: string | null, sort: number) =>
      ds.getRepository(ServiceCategory).save(
        ds.getRepository(ServiceCategory).create({
          tenant: { id: tenant.id } as Tenant,
          name,
          parent_id: parentId,
          sort_order: sort,
          is_active: true,
        }),
      );
    const dental = await mkCategory('Dental', null, 1);
    const hygiene = await mkCategory('Hygiene', dental.id, 1); // a SUBcategory of Dental
    const derma = await mkCategory('Dermatology', null, 2);

    const mkService = (name: string, categoryId: string | null, price: number) =>
      ds.getRepository(Service).save(
        ds.getRepository(Service).create({
          tenant: { id: tenant.id } as Tenant,
          name: `${label} ${name}`,
          public_slug: `${name.toLowerCase()}-${randomUUID().slice(0, 8)}`,
          duration_minutes: 30,
          base_price: price,
          is_active: true,
          ...(categoryId ? { category: { id: categoryId } as ServiceCategory } : {}),
        }),
      );
    const cleaning = await mkService('Cleaning', hygiene.id, 150);
    const laser = await mkService('Laser', derma.id, 400);
    const checkup = await mkService('Checkup', null, 80);

    const mkDoctor = async (name: string) => {
      const user = await ds.getRepository(User).save(
        ds.getRepository(User).create({
          tenant: { id: tenant.id } as Tenant,
          email: `${name.toLowerCase()}-${label}-${SUITE}@example.test`,
          full_name: `Dr ${name}`,
          is_active: true,
        }),
      );
      return ds.getRepository(StaffProfile).save(
        ds.getRepository(StaffProfile).create({
          tenant: { id: tenant.id } as Tenant,
          user: { id: user.id } as User,
          public_slug: `dr-${randomUUID().slice(0, 12)}`,
          is_available_for_booking: true,
          ...PHYSICIAN_PROFILE,
        }),
      );
    };
    const omar = await mkDoctor('Omar');
    const sara = await mkDoctor('Sara');

    // Omar: Dental (covers its Hygiene subcategory), at MAIN only; performs Cleaning + Checkup.
    // Sara: Dermatology, at MAIN and NORTH; performs Laser.
    const classify = (staffId: string, categoryId: string) =>
      ds.getRepository(StaffServiceCategory).save(
        ds.getRepository(StaffServiceCategory).create({
          tenant: { id: tenant.id } as Tenant,
          staff: { id: staffId } as StaffProfile,
          category: { id: categoryId } as ServiceCategory,
        }),
      );
    const assign = (staffId: string, serviceId: string) =>
      ds.getRepository(StaffServiceLink).save(
        ds.getRepository(StaffServiceLink).create({
          tenant: { id: tenant.id } as Tenant,
          staff: { id: staffId } as StaffProfile,
          service: { id: serviceId } as Service,
        }),
      );
    await classify(omar.id, dental.id);
    await classify(sara.id, derma.id);
    await assign(omar.id, cleaning.id);
    await assign(omar.id, checkup.id);
    await assign(sara.id, laser.id);

    const roster = async (staffId: string, branchId: string) => {
      for (let day = 0; day < 7; day += 1) {
        await ds.getRepository(StaffSchedule).save(
          ds.getRepository(StaffSchedule).create({
            tenant: { id: tenant.id } as Tenant,
            staff: { id: staffId } as StaffProfile,
            branch: { id: branchId } as Branch,
            day_of_week: day,
            start_time: '08:00:00',
            end_time: '20:00:00',
            is_active: true,
          }),
        );
      }
    };
    await roster(omar.id, main.id);
    await roster(sara.id, main.id);
    await roster(sara.id, north.id);

    return {
      tenantId: tenant.id,
      main: main.id,
      north: north.id,
      dental: dental.id,
      derma: derma.id,
      cleaning: cleaning.id,
      laser: laser.id,
      checkup: checkup.id,
      omar: omar.id,
      sara: sara.id,
    };
  }

  /** A fresh WhatsApp conversation for clinic A's patient — its own session row. */
  async function conversation() {
    const conv = await e2e.dataSource.getRepository(AiConversation).save(
      e2e.dataSource.getRepository(AiConversation).create({
        tenant: { id: A.tenantId } as Tenant,
        channel: 'WHATSAPP',
        status: 'ACTIVE',
      }),
    );
    let turn = 1;
    const ctx = (): ToolContext => ({
      tenantId: A.tenantId,
      aiConversationId: conv.id,
      actorUserId: bot.id,
      permissions: bot.permissions,
      customerId: patientId,
      channel: 'WHATSAPP',
      turnId: `${conv.id}:${turn}`,
    });
    const call = (name: string, args: Record<string, unknown> = {}) =>
      tools.execute(ctx(), {
        id: randomUUID(),
        name,
        arguments: JSON.stringify(args),
      }) as Promise<Result>;
    const session = async () =>
      ((
        await e2e.dataSource.query(`SELECT session FROM ai_conversations WHERE id = $1`, [conv.id])
      )[0]?.session ?? {}) as Record<string, unknown>;
    return {
      id: conv.id,
      call,
      session,
      nextTurn: () => {
        turn += 1;
      },
    };
  }

  /** The first offered slot of a SLOT-step result. */
  const firstSlot = (step: Result): string =>
    [...(step.days ?? []), ...(step.nextAvailable ?? [])][0]?.slots?.[0]?.startAt;
  const allSlots = (step: Result): string[] =>
    [...(step.days ?? []), ...(step.nextAvailable ?? [])].flatMap((d: Result) =>
      d.slots.map((s: Result) => s.startAt),
    );

  beforeAll(async () => {
    e2e = await createE2eApp();
    tools = e2e.app.get(AiToolDispatchService);
    appointments = e2e.app.get(AppointmentsService);
    queue = e2e.app.get(PatientQueueService);
    customers = e2e.app.get(CustomerService);

    A = await makeClinic('alpha');
    B = await makeClinic('beta');
    bot = await e2e.app.get(WhatsappBotActorService).ensureBotActor(A.tenantId);

    patientId = (
      await customers.create(A.tenantId, {
        full_name: 'WhatsApp Patient',
        phone: `+9665${SUITE.slice(-8)}`,
        email: `whatsapp+${A.tenantId}-patient@bot.internal`,
        whatsapp_id: `9665${SUITE.slice(-8)}`,
        source: 'whatsapp',
      } as never)
    ).id;
    otherPatientId = (
      await customers.create(A.tenantId, {
        full_name: 'Walk-in Patient',
        phone: `+9665${SUITE.slice(0, 8)}`,
        email: `walkin+${A.tenantId}@example.test`,
        source: 'manual',
      } as never)
    ).id;
  }, 180_000);

  afterAll(async () => {
    const q = (sql: string, p: unknown[]) => e2e.dataSource.query(sql, p).catch(() => undefined);
    for (const tenantId of tenantIds) {
      await q(`DELETE FROM ai_tool_calls WHERE tenant_id = $1`, [tenantId]);
      await q(`DELETE FROM ai_conversations WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM queue_entries WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM appointment_services WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM appointment_status_logs WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM appointment_history WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM payment_links WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM scheduled_notifications WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM appointments WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM staff_services WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM staff_service_categories WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM staff_schedules WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM staff_profiles WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM service_prices WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM services WHERE "tenantId" = $1`, [tenantId]);
      await q(`UPDATE service_categories SET "parentId" = NULL WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM service_categories WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM customers WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM branches WHERE "tenantId" = $1`, [tenantId]);
      await q(`DELETE FROM tenant_settings WHERE tenant_id = $1`, [tenantId]);
      await q(`DELETE FROM subscription_usage WHERE tenant_id = $1`, [tenantId]);
      await q(`DELETE FROM free_access_overrides WHERE tenant_id = $1`, [tenantId]);
      await q(`DELETE FROM audit_logs WHERE "tenantId" = $1`, [tenantId]);
      await q(
        `DELETE FROM role_permissions WHERE "roleId" IN (SELECT id FROM roles WHERE "tenantId" = $1)`,
        [tenantId],
      );
      await q(
        `DELETE FROM user_roles WHERE "roleId" IN (SELECT id FROM roles WHERE "tenantId" = $1)`,
        [tenantId],
      );
      await q(`DELETE FROM roles WHERE "tenantId" = $1`, [tenantId]);
      await cleanupTenant(e2e, tenantId);
    }
    await e2e.app.close();
  }, 180_000);

  it('walks the eleven steps in order and books ONE appointment that the Appointments list AND the queue both show', async () => {
    const c = await conversation();

    const start = await c.call(T.GET_OPTIONS);
    expect(start).toMatchObject({ success: true, step: 'BRANCH', stepNumber: 3 });
    expect(start.options.map((o: Result) => o.id).sort()).toEqual([A.main, A.north].sort());

    const branch = await c.call(T.SELECT_BRANCH, { branchId: A.main });
    expect(branch.next.step).toBe('CATEGORY');
    // Main categories only — the Hygiene SUBcategory is folded into Dental.
    expect(branch.next.options.map((o: Result) => o.name)).toEqual([
      'Dental',
      'Dermatology',
      'Other services',
    ]);

    const category = await c.call(T.SELECT_CATEGORY, { categoryId: A.dental });
    expect(category.next.step).toBe('SERVICE');
    expect(category.next.options).toEqual([
      expect.objectContaining({ id: A.cleaning, name: 'alpha Cleaning' }),
    ]);

    const service = await c.call(T.SELECT_SERVICE, { serviceId: A.cleaning });
    // Omar is the only one who performs it here: filled in and said, not asked.
    expect(service.autoSelected).toEqual({ doctor: 'Dr Omar' });
    expect(service.next.step).toBe('SLOT');
    const slot = firstSlot(service.next);
    expect(slot).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const chosen = await c.call(T.SELECT_SLOT, { startAt: slot });
    expect(chosen.next.step).toBe('INSURANCE');

    const insured = await c.call(T.SET_INSURANCE, { hasInsurance: false });
    expect(insured.next).toMatchObject({ success: true, step: 'IDENTITY' });
    expect((await c.call(T.CONFIRM)).success).toBe(false);

    const idNumber = await giveIdentity(e2e.app, A.tenantId, c.id);
    const reviewed = await c.call(T.REVIEW);
    expect(JSON.stringify(reviewed)).not.toContain(idNumber);
    expect(reviewed.review).toMatchObject({
      patientId: `National ID ending ${idNumber.slice(-4)}`,
      branch: 'alpha Main',
      category: 'Dental',
      service: 'alpha Cleaning',
      doctor: 'Dr Omar',
      insurance: 'no',
      patient: 'WhatsApp Patient',
    });

    // Same turn as the review: refused.
    expect((await c.call(T.CONFIRM)).errorCode).toBe('AWAITING_PATIENT_CONFIRMATION');

    c.nextTurn(); // the patient answers "yes"
    const booked = await c.call(T.CONFIRM);
    expect(booked).toMatchObject({ success: true, appointmentId: expect.any(String) });

    // Saved on the patient's own record, and gone from the chat session.
    expect(await customers.findOneOrThrow(A.tenantId, patientId)).toMatchObject({
      national_id: idNumber,
      national_id_type: 'NATIONAL_ID',
    });
    expect((await c.session()).patientIdentity).toBeNull();

    const rows = await e2e.dataSource.query(
      `SELECT id, "tenantId", "branchId", "staffId", "customerId", source, status
         FROM appointments WHERE "tenantId" = $1 AND "customerId" = $2`,
      [A.tenantId, patientId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: booked.appointmentId,
      branchId: A.main,
      staffId: A.omar,
      customerId: patientId,
      source: AppointmentSource.WHATSAPP_BOT,
      status: AppointmentStatus.CONFIRMED,
    });

    // The Appointments page reads GET /appointments → findAll: no source filter, it is there.
    const list = await appointments.findAll(
      A.tenantId,
      { page: 1, limit: 50 } as never,
      reader(),
    );
    expect(list.data.map((a: Result) => a.id)).toContain(booked.appointmentId);
    expect(list.data.find((a: Result) => a.id === booked.appointmentId)).toMatchObject({
      source: AppointmentSource.WHATSAPP_BOT,
    });
    // ...and the same date filter the page sends finds it too.
    const sameDay = await appointments.findAll(
      A.tenantId,
      {
        page: 1,
        limit: 50,
        from: new Date(Date.parse(slot) - 3 * 3_600_000).toISOString(),
        to: new Date(Date.parse(slot) + 3 * 3_600_000).toISOString(),
      } as never,
      reader(),
    );
    expect(sameDay.data.map((a: Result) => a.id)).toContain(booked.appointmentId);

    // The queue board reads the SAME row for that branch-day.
    const day = await queue.day(A.tenantId, reader(), {
      branchId: A.main,
      date: booked.localDate,
    } as never);
    expect(JSON.stringify(day.data)).toContain(booked.appointmentId);

    // The selection is cleared for a next booking; the clinic stays locked.
    expect(await c.session()).toMatchObject({
      selectedClinicId: A.tenantId,
      selectedStartAt: null,
      lastBooking: { appointmentId: booked.appointmentId },
    });
  });

  it('a repeated "yes" books nothing more', async () => {
    const c = await conversation();
    await c.call(T.SELECT_BRANCH, { branchId: A.main });
    await c.call(T.SELECT_CATEGORY, { categoryId: 'uncategorized' });
    await c.call(T.SELECT_SERVICE, { serviceId: A.checkup });
    // Checkup is ticked for Omar only.
    expect((await c.session()).selectedDoctorId).toBe(A.omar);
    const doctor = await c.call(T.SELECT_DOCTOR, { staffId: A.omar });
    // A time after the first test's booking, so the two never collide.
    const slot = allSlots(doctor.next).slice(-1)[0];
    await c.call(T.SELECT_SLOT, { startAt: slot });
    // The first test's booking put the ID on this patient's record: not asked again.
    const review = await c.call(T.SET_INSURANCE, { hasInsurance: true });
    expect(review.next).toMatchObject({ step: 'REVIEW', review: { patientId: 'already recorded' } });
    c.nextTurn();
    const first = await c.call(T.CONFIRM);
    const again = await c.call(T.CONFIRM);
    c.nextTurn();
    const later = await c.call(T.CONFIRM);
    expect(first.success).toBe(true);
    expect(again).toMatchObject({ alreadyBooked: true, appointmentId: first.appointmentId });
    expect(later).toMatchObject({ alreadyBooked: true, appointmentId: first.appointmentId });

    const rows = await e2e.dataSource.query(
      `SELECT id FROM appointments WHERE "tenantId" = $1 AND "staffId" = $2 AND start_at = $3`,
      [A.tenantId, A.omar, slot],
    );
    expect(rows).toHaveLength(1);
    // The insurance answer reached the patient record.
    const customer = await customers.findOneOrThrow(A.tenantId, patientId);
    expect(customer.has_health_insurance).toBe(true);
  });

  it('only the doctors who perform the chosen service, at the chosen branch', async () => {
    const c = await conversation();
    await c.call(T.SELECT_BRANCH, { branchId: A.main });
    await c.call(T.SELECT_CATEGORY, { categoryId: A.derma });
    await c.call(T.SELECT_SERVICE, { serviceId: A.laser });
    expect((await c.session()).selectedDoctorId).toBe(A.sara);
    const wrong = await c.call(T.SELECT_DOCTOR, { staffId: A.omar });
    expect(wrong).toMatchObject({ success: false, errorCode: 'INVALID_CHOICE' });
  });

  it('a service id from another category is refused', async () => {
    const c = await conversation();
    await c.call(T.SELECT_BRANCH, { branchId: A.main });
    await c.call(T.SELECT_CATEGORY, { categoryId: A.derma });
    const wrong = await c.call(T.SELECT_SERVICE, { serviceId: A.cleaning });
    expect(wrong).toMatchObject({ success: false, errorCode: 'INVALID_CHOICE' });
    expect(wrong.current.options.map((o: Result) => o.id)).toEqual([A.laser]);
  });

  it('confined to the clinic: another clinic’s branch, service or doctor is never an option', async () => {
    const c = await conversation();
    const foreignBranch = await c.call(T.SELECT_BRANCH, { branchId: B.main });
    expect(foreignBranch).toMatchObject({ success: false, errorCode: 'INVALID_CHOICE' });
    expect(JSON.stringify(foreignBranch)).not.toContain(B.main);

    await c.call(T.SELECT_BRANCH, { branchId: A.main });
    await c.call(T.SELECT_CATEGORY, { categoryId: A.dental });
    const foreignService = await c.call(T.SELECT_SERVICE, { serviceId: B.cleaning });
    expect(foreignService.errorCode).toBe('INVALID_CHOICE');
    await c.call(T.SELECT_SERVICE, { serviceId: A.cleaning });
    const foreignDoctor = await c.call(T.SELECT_DOCTOR, { staffId: B.omar });
    expect(foreignDoctor.errorCode).toBe('INVALID_CHOICE');
  });

  it('confined to the branch: the North branch offers only what is bookable THERE', async () => {
    const c = await conversation();
    const res = await c.call(T.SELECT_BRANCH, { branchId: A.north });
    // Omar does not work at North, so Dental and the uncategorised Checkup vanish.
    expect((await c.session()).selectedCategoryId).toBe(A.derma);
    expect(res.next.options.map((o: Result) => o.id)).toEqual([A.laser]);
  });

  it('a service named first is asked for once: branch, category and doctor follow from it', async () => {
    const c = await conversation();
    const named = await c.call(T.SELECT_SERVICE, { serviceName: 'alpha cleaning' });
    expect(named).toMatchObject({ success: true, remembered: { service: 'alpha Cleaning' } });
    expect(named.next.step).toBe('BRANCH');
    c.nextTurn(); // a later message: only what the server stored can help here
    const branch = await c.call(T.SELECT_BRANCH, { branchId: A.main });
    expect(branch.kept).toEqual(['service alpha Cleaning']);
    expect(branch.next.step).toBe('SLOT');
    expect(await c.session()).toMatchObject({
      selectedCategoryId: A.dental,
      selectedServiceIds: [A.cleaning],
      selectedDoctorId: A.omar,
    });
    // Another clinic's service name finds nothing here.
    const other = await conversation();
    const foreign = await other.call(T.SELECT_SERVICE, { serviceName: 'beta Cleaning' });
    expect(foreign.success).toBe(false);
    expect(JSON.stringify(foreign)).not.toContain(B.cleaning);
  });

  it('changing the branch keeps the service, doctor and time that are valid there too', async () => {
    const c = await conversation();
    await c.call(T.SELECT_BRANCH, { branchId: A.main });
    await c.call(T.SELECT_CATEGORY, { categoryId: A.derma });
    await c.call(T.SELECT_SERVICE, { serviceId: A.laser });
    const doctor = await c.call(T.SELECT_DOCTOR, { staffId: A.sara });
    await c.call(T.SELECT_SLOT, { startAt: firstSlot(doctor.next) });

    const moved = await c.call(T.SELECT_BRANCH, { branchId: A.north });
    expect(moved.kept).toEqual(['service alpha Laser', 'doctor', 'time']);
    expect(moved.next.step).toBe('INSURANCE');
    expect(await c.session()).toMatchObject({
      selectedBranchId: A.north,
      selectedCategoryId: A.derma,
      selectedServiceIds: [A.laser],
      selectedDoctorId: A.sara,
      selectedStartAt: firstSlot(doctor.next),
    });

    // ...and one that is NOT offered there is dropped, and said.
    const d = await conversation();
    await d.call(T.SELECT_BRANCH, { branchId: A.main });
    await d.call(T.SELECT_SERVICE, { serviceName: 'alpha Cleaning' });
    const gone = await d.call(T.SELECT_BRANCH, { branchId: A.north });
    expect(gone.serviceNotOfferedHere).toBe(true);
    expect(await d.session()).toMatchObject({
      selectedServiceIds: null,
      selectedDoctorId: null,
    });
  });

  it('a session left on another clinic is started over before anything is offered', async () => {
    const c = await conversation();
    await e2e.dataSource.query(
      `UPDATE ai_conversations SET session = $2::jsonb WHERE id = $1`,
      [
        c.id,
        JSON.stringify({
          selectedClinicId: B.tenantId,
          selectedBranchId: B.main,
          selectedServiceIds: [B.cleaning],
          selectedDoctorId: B.omar,
        }),
      ],
    );
    const res = await c.call(T.GET_OPTIONS);
    expect(res.step).toBe('BRANCH');
    expect(await c.session()).toMatchObject({
      selectedClinicId: A.tenantId,
      selectedBranchId: null,
      selectedServiceIds: null,
      selectedDoctorId: null,
    });
  });

  it('a taken slot is refused, and a slot taken after the review is caught before booking', async () => {
    const c = await conversation();
    await c.call(T.SELECT_BRANCH, { branchId: A.main });
    await c.call(T.SELECT_CATEGORY, { categoryId: A.dental });
    await c.call(T.SELECT_SERVICE, { serviceId: A.cleaning });
    const doctor = await c.call(T.SELECT_DOCTOR, { staffId: A.omar });
    const [s1, s2] = allSlots(doctor.next).slice(2, 4);

    // Someone else books s1 at the desk.
    await appointments.create(A.tenantId, bot.id, {
      branchId: A.main,
      customerId: otherPatientId,
      staffId: A.omar,
      startAt: s1,
      serviceIds: [A.cleaning],
      source: AppointmentSource.MANUAL,
    } as never);
    const taken = await c.call(T.SELECT_SLOT, { startAt: s1 });
    expect(taken).toMatchObject({ success: false, errorCode: 'SLOT_NOT_AVAILABLE' });
    expect(allSlots(taken.current)).not.toContain(s1);

    // s2 is free when chosen and reviewed...
    await c.call(T.SELECT_SLOT, { startAt: s2 });
    const review = await c.call(T.SET_INSURANCE, { hasInsurance: false });
    expect(review.next.step).toBe('REVIEW');
    // ...then taken at the desk before the patient answers.
    await appointments.create(A.tenantId, bot.id, {
      branchId: A.main,
      customerId: otherPatientId,
      staffId: A.omar,
      startAt: s2,
      serviceIds: [A.cleaning],
      source: AppointmentSource.MANUAL,
    } as never);
    c.nextTurn();
    const confirm = await c.call(T.CONFIRM);
    expect(confirm).toMatchObject({ success: false, errorCode: 'BOOKING_FAILED' });
    expect(confirm.next.step).toBe('SLOT');

    const mine = await e2e.dataSource.query(
      `SELECT id FROM appointments WHERE "tenantId" = $1 AND "customerId" = $2 AND start_at = ANY($3::timestamptz[])`,
      [A.tenantId, patientId, [s1, s2]],
    );
    expect(mine).toHaveLength(0);
  });

  it('book_appointment with model-chosen ids is refused on WhatsApp — nothing is written', async () => {
    const c = await conversation();
    const before = await e2e.dataSource.query(
      `SELECT count(*)::int AS n FROM appointments WHERE "tenantId" = $1`,
      [A.tenantId],
    );
    const res = await c.call(AI_TOOL.BOOK_APPOINTMENT, {
      branchId: A.main,
      staffId: A.omar,
      startAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      serviceIds: [A.cleaning],
    });
    expect(res.success).toBe(false);
    const after = await e2e.dataSource.query(
      `SELECT count(*)::int AS n FROM appointments WHERE "tenantId" = $1`,
      [A.tenantId],
    );
    expect(after[0].n).toBe(before[0].n);
  });
});
