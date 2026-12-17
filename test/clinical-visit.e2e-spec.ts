/**
 * Clinical visit saved from the queue popup
 * (`GET /clinical/appointments/:id/context`, `POST /clinical/appointments/:id/visit`).
 *
 * Pins the guarantees the popup relies on:
 *   - the record lands on the APPOINTMENT's single encounter, for the right
 *     patient, and shows in that patient's CRM timeline (and nobody else's);
 *   - a burst of identical saves writes ONE entry / ONE encounter;
 *   - a doctor reaches only their own appointments (404 otherwise), another
 *     clinic's appointment is a 404, a nurse is limited to NOTE/VITALS;
 *   - a rejected or refused save leaves nothing behind.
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
import { Role } from '../src/entities/Auth&RBAC/Role';
import { RolePermission } from '../src/entities/Auth&RBAC/RolePermission';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { Permission } from '../src/entities/Auth&RBAC/Permission';
import { ClinicalEncounter } from '../src/entities/Clinical/ClinicalEncounter';
import { ClinicalEntry } from '../src/entities/Clinical/ClinicalEntry';
import { AppointmentSource, AppointmentStatus } from '../src/entities/enums';
import { ProfessionalTitle } from '../src/entities/Staff/professional-title.enum';
import { PERMISSION, ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);
// Staff cannot overlap (appointments_no_overlap): every fixture gets its own slot.
let slot = 0;

describe('Clinical visit from the queue (HTTP e2e)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchId: string;
  let foreignBranchId: string;
  let doctorA: { staffId: string; userId: string; token: string };
  let doctorB: { staffId: string; userId: string; token: string };
  let nurseToken: string;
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
    return {
      staffId: staff.id,
      userId: user.id,
      token: await token(user.id, owner.tenantId),
    };
  };

  /** A user whose custom role carries EXACTLY the given permission slugs (optionally with a StaffProfile). */
  const makeCustomActor = async (
    slugs: string[],
    label: string,
    withStaff = false,
  ) => {
    const ds = e2e.dataSource;
    const perms = await ds
      .getRepository(Permission)
      .createQueryBuilder('p')
      .where('p.slug IN (:...slugs)', { slugs })
      .getMany();
    if (perms.length !== slugs.length) {
      throw new Error(`Seeded permissions missing for: ${slugs.join(', ')}`);
    }
    const suffix = `${label}-${randomUUID().slice(0, 8)}`;
    const role = await ds.getRepository(Role).save(
      ds.getRepository(Role).create({
        tenant: { id: owner.tenantId } as Tenant,
        name: `CV ${suffix}`,
        slug: `cv-${suffix}`,
        is_system: false,
      }),
    );
    await ds
      .getRepository(RolePermission)
      .save(
        perms.map((p) =>
          ds.getRepository(RolePermission).create({ role, permission: p }),
        ),
      );
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: owner.tenantId } as Tenant,
        email: `${suffix}@example.test`,
        full_name: `CV ${suffix}`,
        is_active: true,
      }),
    );
    await ds.getRepository(UserRole).save(
      ds.getRepository(UserRole).create({
        user: { id: user.id } as User,
        role: { id: role.id } as Role,
      }),
    );
    let staffId: string | null = null;
    if (withStaff) {
      staffId = (
        await ds.getRepository(StaffProfile).save(
          ds.getRepository(StaffProfile).create({
            public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
            tenant: { id: owner.tenantId } as Tenant,
            user: { id: user.id } as User,
            is_available_for_booking: true,
          }),
        )
      ).id;
    }
    return {
      userId: user.id,
      staffId,
      token: await token(user.id, owner.tenantId),
    };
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

  const makeAppointment = async (
    staffId: string,
    over: {
      tenantId?: string;
      branch?: string;
      status?: AppointmentStatus;
      customerId?: string;
    } = {},
  ) => {
    const ds = e2e.dataSource;
    const tenantId = over.tenantId ?? owner.tenantId;
    const suffix = randomUUID().slice(0, 8);
    const customerId =
      over.customerId ??
      (
        await ds.getRepository(Customer).save(
          ds.getRepository(Customer).create({
            tenant: { id: tenantId } as Tenant,
            full_name: `Patient ${suffix}`,
            phone: `+9665${suffix}`,
            email: `p-${suffix}@example.test`,
            gender: 'female',
          }),
        )
      ).id;
    const startAt = new Date(
      Date.parse(`${TODAY}T00:00:00.000Z`) + (slot++ % 40) * 1_800_000,
    );
    const appt = await ds.getRepository(Appointment).save(
      ds.getRepository(Appointment).create({
        tenant: { id: tenantId } as Tenant,
        branch: { id: over.branch ?? branchId } as Branch,
        customer: { id: customerId } as Customer,
        staff: { id: staffId } as StaffProfile,
        start_at: startAt,
        end_at: new Date(startAt.getTime() + 1_800_000),
        status: over.status ?? AppointmentStatus.IN_PROGRESS,
        source: AppointmentSource.MANUAL,
        currency: 'SAR',
      }),
    );
    return { appointmentId: appt.id, customerId };
  };

  const http = () => request(e2e.app.getHttpServer());
  const save = (tok: string, appointmentId: string, entries: unknown[]) =>
    http()
      .post(`${API}/clinical/appointments/${appointmentId}/visit`)
      .set(...authHeader(tok))
      .send({ entries });
  const context = (tok: string, appointmentId: string) =>
    http()
      .get(`${API}/clinical/appointments/${appointmentId}/context`)
      .set(...authHeader(tok));
  const timeline = (tok: string, customerId: string) =>
    http()
      .get(`${API}/clinical/patients/${customerId}/timeline`)
      .set(...authHeader(tok));

  const note = (text: string) => ({ kind: 'NOTE', data: { text } });
  const countEncounters = (appointmentId: string) =>
    e2e.dataSource
      .getRepository(ClinicalEncounter)
      .count({ where: { appointment: { id: appointmentId } } });
  const countEntries = (customerId: string) =>
    e2e.dataSource
      .getRepository(ClinicalEntry)
      .count({ where: { customer: { id: customerId } } });

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'cvisit-owner');
    foreign = await createOwnerFixture(e2e, 'cvisit-foreign');
    branchId = await makeBranch(owner.tenantId, 'Visit Branch');
    foreignBranchId = await makeBranch(foreign.tenantId, 'Foreign Branch');
    doctorA = await makeDoctor('Doctor A');
    doctorB = await makeDoctor('Doctor B');
    const nurse = await makeUserWithRole(owner.tenantId, ROLE.NURSE, 'nurse');
    nurseToken = await token(nurse.id, owner.tenantId);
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

  describe('saving', () => {
    it('stores the record on the appointment encounter for the right patient and shows it in that patient timeline only', async () => {
      const a = await makeAppointment(doctorA.staffId);
      const other = await makeAppointment(doctorA.staffId);

      const res = await save(doctorA.token, a.appointmentId, [
        note('Cough for 3 days'),
        { kind: 'DIAGNOSIS', data: { label: 'Bronchitis', status: 'ACTIVE' } },
        {
          kind: 'MEDICATION',
          data: { name: 'Amoxicillin', dose: '500mg', active: true },
        },
        {
          kind: 'VITALS',
          data: { systolic: 120, diastolic: 80, heartRate: 70 },
        },
      ]).expect(201);
      expect(res.body).toMatchObject({
        customerId: a.customerId,
        created: 4,
        duplicates: 0,
      });

      const enc = await e2e.dataSource
        .getRepository(ClinicalEncounter)
        .findOneOrFail({
          where: { id: res.body.encounterId },
          relations: {
            appointment: true,
            customer: true,
            author: true,
            branch: true,
          },
        });
      expect(enc.appointment?.id).toBe(a.appointmentId);
      expect(enc.customer.id).toBe(a.customerId);
      expect(enc.author.id).toBe(doctorA.userId);
      expect(enc.branch?.id).toBe(branchId);

      const tl = await timeline(owner.token, a.customerId).expect(200);
      const kinds = tl.body.data
        .filter((i: any) => i.type === 'ENTRY')
        .map((i: any) => i.kind)
        .sort();
      expect(kinds).toEqual(['DIAGNOSIS', 'MEDICATION', 'NOTE', 'VITALS']);
      expect(tl.body.data.some((i: any) => i.type === 'ENCOUNTER')).toBe(true);

      const otherTl = await timeline(owner.token, other.customerId).expect(200);
      expect(otherTl.body.data).toHaveLength(0);
    });

    it('returns the persisted entries it wrote and skips repeats', async () => {
      const a = await makeAppointment(doctorA.staffId);
      const first = await save(doctorA.token, a.appointmentId, [
        note('Persisted'),
      ]).expect(201);
      expect(first.body.entries).toHaveLength(1);
      expect(first.body.entries[0]).toMatchObject({
        kind: 'NOTE',
        data: { text: 'Persisted' },
      });
      expect(first.body.entries[0].id).toEqual(expect.any(String));
      const again = await save(doctorA.token, a.appointmentId, [
        note('Persisted'),
      ]).expect(201);
      expect(again.body).toMatchObject({
        created: 0,
        duplicates: 1,
        entries: [],
      });
    });

    it('a burst of identical saves writes one encounter and one entry', async () => {
      const a = await makeAppointment(doctorA.staffId);
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          save(doctorA.token, a.appointmentId, [note('Same note')]),
        ),
      );
      expect(results.every((r) => r.status === 201)).toBe(true);
      expect(results.reduce((n, r) => n + r.body.created, 0)).toBe(1);
      expect(new Set(results.map((r) => r.body.encounterId)).size).toBe(1);
      expect(await countEncounters(a.appointmentId)).toBe(1);
      expect(await countEntries(a.customerId)).toBe(1);
    });

    it('a later save adds to the same encounter and leaves earlier entries untouched', async () => {
      const a = await makeAppointment(doctorA.staffId);
      const first = await save(doctorA.token, a.appointmentId, [
        note('First'),
      ]).expect(201);
      const second = await save(doctorA.token, a.appointmentId, [
        note('Second'),
      ]).expect(201);
      expect(second.body.encounterId).toBe(first.body.encounterId);
      expect(await countEncounters(a.appointmentId)).toBe(1);

      const ctx = await context(doctorA.token, a.appointmentId).expect(200);
      expect(ctx.body.visitEntries.map((e: any) => e.data.text)).toEqual([
        'First',
        'Second',
      ]);
    });

    it('a second encounter for the same appointment is impossible at the database level', async () => {
      const a = await makeAppointment(doctorA.staffId);
      await save(doctorA.token, a.appointmentId, [note('x')]).expect(201);
      const repo = e2e.dataSource.getRepository(ClinicalEncounter);
      await expect(
        repo.save(
          repo.create({
            tenant: { id: owner.tenantId } as Tenant,
            customer: { id: a.customerId } as Customer,
            appointment: { id: a.appointmentId } as Appointment,
            author: { id: doctorA.userId } as User,
            occurred_at: new Date(),
          }),
        ),
      ).rejects.toThrow(/UQ_clinical_encounters_appointment|duplicate key/);
    });

    it('invalid input stores nothing - not even the encounter', async () => {
      const a = await makeAppointment(doctorA.staffId);
      await save(doctorA.token, a.appointmentId, [
        note('valid first'),
        { kind: 'VITALS', data: { systolic: 9999 } },
      ]).expect(400);
      expect(await countEncounters(a.appointmentId)).toBe(0);
      expect(await countEntries(a.customerId)).toBe(0);

      await save(doctorA.token, a.appointmentId, []).expect(400);
    });

    it.each([
      AppointmentStatus.CANCELLED,
      AppointmentStatus.NO_SHOW,
      AppointmentStatus.PENDING_PAYMENT,
    ])('refuses to document an appointment in status %s', async (status) => {
      const a = await makeAppointment(doctorA.staffId, { status });
      await save(doctorA.token, a.appointmentId, [note('x')]).expect(409);
      expect(await countEncounters(a.appointmentId)).toBe(0);
    });
  });

  describe('context', () => {
    it('returns the patient header and clinical background for the popup', async () => {
      const a = await makeAppointment(doctorA.staffId);
      await e2e.dataSource.getRepository(ClinicalEntry).save(
        e2e.dataSource.getRepository(ClinicalEntry).create({
          tenant: { id: owner.tenantId } as Tenant,
          customer: { id: a.customerId } as Customer,
          kind: 'ALLERGY' as any,
          data: { substance: 'Penicillin', severity: 'SEVERE' },
          recorded_at: new Date(),
          author: { id: doctorA.userId } as User,
        }),
      );
      const res = await context(doctorA.token, a.appointmentId).expect(200);
      expect(res.body.patient).toMatchObject({
        id: a.customerId,
        gender: 'female',
      });
      expect(res.body.patient.fullName).toMatch(/^Patient /);
      expect(res.body.allergies[0]).toMatchObject({ substance: 'Penicillin' });
      expect(res.body.encounterId).toBeNull();
    });
  });

  describe('owner as service provider', () => {
    let ownStaffId: string;
    let mine: string;
    let theirs: string;

    const flags = async (tok: string) => {
      const res = await http()
        .get(`${API}/queue/day`)
        .query({ branchId })
        .set(...authHeader(tok))
        .expect(200);
      const rows: {
        appointmentId: string;
        entryId: string | null;
        callerIsProvider: boolean;
      }[] = res.body.data;
      return {
        mine: rows.find((r) => r.appointmentId === mine),
        theirs: rows.find((r) => r.appointmentId === theirs),
      };
    };
    const post = (tok: string, path: string) =>
      http()
        .post(`${API}/queue/${path}`)
        .set(...authHeader(tok))
        .send();

    beforeAll(async () => {
      const repo = e2e.dataSource.getRepository(StaffProfile);
      ownStaffId = (
        await repo.save(
          repo.create({
            public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
            tenant: { id: owner.tenantId } as Tenant,
            user: { id: owner.userId } as User,
            is_available_for_booking: true,
            is_medical_provider: true,
            professional_title: ProfessionalTitle.PHYSICIAN,
          }),
        )
      ).id;
      const status = AppointmentStatus.CONFIRMED;
      mine = (await makeAppointment(ownStaffId, { status })).appointmentId;
      theirs = (await makeAppointment(doctorA.staffId, { status }))
        .appointmentId;
    });

    it('marks only the visits assigned to the owner as theirs to treat', async () => {
      const rows = await flags(owner.token);
      expect(rows.mine?.callerIsProvider).toBe(true);
      expect(rows.theirs?.callerIsProvider).toBe(false);
    });

    it('a doctor keeps their own visit and still does not see the owner visit', async () => {
      const rows = await flags(doctorA.token);
      // A doctor's access comes from their own scope, not from this flag.
      expect(rows.theirs).toBeDefined();
      expect(rows.mine).toBeUndefined();
      await context(doctorA.token, theirs).expect(200);
      await context(doctorA.token, mine).expect(404);
    });

    it('nurse and receptionist are the treating provider of neither', async () => {
      for (const tok of [nurseToken, receptionistToken]) {
        const rows = await flags(tok);
        expect(rows.mine?.callerIsProvider).toBe(false);
        expect(rows.theirs?.callerIsProvider).toBe(false);
      }
    });

    it('the owner runs the whole consultation: arrive, start, record, complete', async () => {
      await post(owner.token, `appointments/${mine}/arrived`).expect(200);
      const entryId = (await flags(owner.token)).mine!.entryId!;
      await post(owner.token, `${entryId}/start`).expect(200);
      await context(owner.token, mine).expect(200);
      await save(owner.token, mine, [
        { kind: 'DIAGNOSIS', data: { label: 'Migraine', status: 'ACTIVE' } },
      ]).expect(201);
      await post(owner.token, `${entryId}/complete`).expect(200);
      const done = await e2e.dataSource
        .getRepository(Appointment)
        .findOneOrFail({ where: { id: mine } });
      expect(done.status).toBe(AppointmentStatus.COMPLETED);
    });

    it('switching the care profile off ends provider status on the same visit', async () => {
      await e2e.dataSource
        .getRepository(StaffProfile)
        .update({ id: ownStaffId }, { is_medical_provider: false });
      expect((await flags(owner.token)).mine?.callerIsProvider).toBe(false);
    });
  });

  describe('authorization + tenant isolation', () => {
    it('a doctor cannot read or write another doctor appointment (404)', async () => {
      const a = await makeAppointment(doctorA.staffId);
      await context(doctorB.token, a.appointmentId).expect(404);
      await save(doctorB.token, a.appointmentId, [note('x')]).expect(404);
      expect(await countEncounters(a.appointmentId)).toBe(0);
    });

    it('another clinic gets a 404 for both routes', async () => {
      const a = await makeAppointment(doctorA.staffId);
      await context(foreign.token, a.appointmentId).expect(404);
      await save(foreign.token, a.appointmentId, [note('x')]).expect(404);
      expect(await countEncounters(a.appointmentId)).toBe(0);
    });

    it('an unknown id is a 404 and a malformed id is a 400', async () => {
      await context(doctorA.token, randomUUID()).expect(404);
      await context(doctorA.token, 'not-a-uuid').expect(400);
    });

    it('a doctor-like custom role WITHOUT status.update is still confined to its own appointments', async () => {
      const actor = await makeCustomActor(
        [
          PERMISSION.CLINICAL_RECORDS_READ,
          PERMISSION.CLINICAL_RECORDS_MANAGE,
          PERMISSION.APPOINTMENTS_READ_OWN,
        ],
        'ownonly',
        true,
      );
      const mine = await makeAppointment(actor.staffId!);
      const theirs = await makeAppointment(doctorA.staffId);
      await save(actor.token, mine.appointmentId, [note('mine')]).expect(201);
      await context(actor.token, mine.appointmentId).expect(200);
      await context(actor.token, theirs.appointmentId).expect(404);
      await save(actor.token, theirs.appointmentId, [note('x')]).expect(404);
      expect(await countEncounters(theirs.appointmentId)).toBe(0);
    });

    it('a clinical-only role with no appointment permission cannot reach any appointment (403)', async () => {
      const actor = await makeCustomActor(
        [PERMISSION.CLINICAL_RECORDS_READ, PERMISSION.CLINICAL_RECORDS_MANAGE],
        'clinonly',
      );
      const a = await makeAppointment(doctorA.staffId);
      await context(actor.token, a.appointmentId).expect(403);
      await save(actor.token, a.appointmentId, [note('x')]).expect(403);
      expect(await countEncounters(a.appointmentId)).toBe(0);
    });

    it('a doctor-like role with no StaffProfile is fail-closed (404)', async () => {
      const actor = await makeCustomActor(
        [
          PERMISSION.CLINICAL_RECORDS_READ,
          PERMISSION.CLINICAL_RECORDS_MANAGE,
          PERMISSION.APPOINTMENTS_READ_OWN,
        ],
        'nostaff',
      );
      const a = await makeAppointment(doctorA.staffId);
      await context(actor.token, a.appointmentId).expect(404);
      await save(actor.token, a.appointmentId, [note('x')]).expect(404);
    });

    it('the owner (tenant-wide) may document any appointment of the clinic', async () => {
      const a = await makeAppointment(doctorA.staffId);
      await save(owner.token, a.appointmentId, [note('by owner')]).expect(201);
    });

    it('a nurse may record NOTE and VITALS but not DIAGNOSIS or MEDICATION', async () => {
      const a = await makeAppointment(doctorA.staffId);
      await save(nurseToken, a.appointmentId, [
        note('Nurse note'),
        { kind: 'VITALS', data: { heartRate: 80 } },
      ]).expect(201);
      await save(nurseToken, a.appointmentId, [
        { kind: 'DIAGNOSIS', data: { label: 'x', status: 'ACTIVE' } },
      ]).expect(403);
      await save(nurseToken, a.appointmentId, [
        { kind: 'MEDICATION', data: { name: 'x', active: true } },
      ]).expect(403);
      expect(await countEntries(a.customerId)).toBe(2);
    });

    it('a role without clinical permissions is refused (403)', async () => {
      const a = await makeAppointment(doctorA.staffId);
      await context(receptionistToken, a.appointmentId).expect(403);
      await save(receptionistToken, a.appointmentId, [note('x')]).expect(403);
    });

    it('no token is a 401', async () => {
      const a = await makeAppointment(doctorA.staffId);
      await http()
        .post(`${API}/clinical/appointments/${a.appointmentId}/visit`)
        .send({ entries: [note('x')] })
        .expect(401);
    });

    it('a foreign-clinic appointment never becomes reachable through the foreign branch id either', async () => {
      const fStaffUser = await makeUserWithRole(
        foreign.tenantId,
        ROLE.DOCTOR,
        'fdoc',
      );
      const fStaff = await e2e.dataSource.getRepository(StaffProfile).save(
        e2e.dataSource.getRepository(StaffProfile).create({
          public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
          tenant: { id: foreign.tenantId } as Tenant,
          user: { id: fStaffUser.id } as User,
          is_available_for_booking: true,
        }),
      );
      const f = await makeAppointment(fStaff.id, {
        tenantId: foreign.tenantId,
        branch: foreignBranchId,
      });
      await save(doctorA.token, f.appointmentId, [note('x')]).expect(404);
      expect(await countEntries(f.customerId)).toBe(0);
    });
  });
});
