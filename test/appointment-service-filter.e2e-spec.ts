/**
 * BE-01 — filtering the appointment list by service must not change WHICH services an appointment
 * reports. `findAll` put the filter on the same joined `services` relation it loads, so the join
 * kept only the matching rows and an appointment with services [A, B] filtered by A came back with
 * just [A]. Real Postgres: the bug lives in the SQL TypeORM generates, so a mock cannot show it.
 */
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { AppointmentsService } from '../src/modules/appointment/appointment.service';
import { Appointment } from '../src/entities/Calendar&Appointments/Appointment';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Customer } from '../src/entities/CRM/Customer';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import {
  AppointmentPaymentStatus,
  AppointmentStatus,
} from '../src/entities/enums';

describe('Appointment list: service filter keeps the full service list (BE-01)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let service: AppointmentsService;
  let svcA: string;
  let svcB: string;
  let svcC: string;
  let both: string; // appointment with services A + B
  let onlyC: string; // appointment with service C only

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'be01');
    service = e2e.app.get(AppointmentsService);
    const ds = e2e.dataSource;
    const sfx = randomUUID().slice(0, 8);

    const branch = await ds.getRepository(Branch).save(
      ds.getRepository(Branch).create({
        tenant: { id: owner.tenantId } as Tenant,
        name: `Branch ${sfx}`,
        timezone: 'UTC',
        is_active: true,
      }),
    );
    const customer = await ds.getRepository(Customer).save(
      ds.getRepository(Customer).create({
        tenant: { id: owner.tenantId } as Tenant,
        full_name: `Patient ${sfx}`,
        phone: `+9665${sfx.slice(0, 8)}`,
        email: `p-${sfx}@example.test`,
      }),
    );

    const mkService = async (name: string): Promise<string> => {
      const [row] = await ds.query(
        `INSERT INTO services ("tenantId", name, duration_minutes, public_slug)
         VALUES ($1, $2, 30, $3) RETURNING id`,
        [owner.tenantId, `${name} ${sfx}`, `${name.toLowerCase()}-${sfx}`],
      );
      return row.id;
    };
    svcA = await mkService('A');
    svcB = await mkService('B');
    svcC = await mkService('C');

    const mkAppointment = async (
      day: number,
      services: string[],
    ): Promise<string> => {
      const repo = ds.getRepository(Appointment);
      const start = new Date(Date.UTC(2032, 5, day, 10, 0, 0));
      const apt = await repo.save(
        repo.create({
          tenant: { id: owner.tenantId } as Tenant,
          branch: { id: branch.id } as Branch,
          customer: { id: customer.id } as Customer,
          start_at: start,
          end_at: new Date(start.getTime() + 30 * 60_000),
          status: AppointmentStatus.CONFIRMED,
          payment_status: AppointmentPaymentStatus.UNPAID,
        } as Partial<Appointment>),
      );
      for (const s of services) {
        await ds.query(
          `INSERT INTO appointment_services ("tenantId", "appointmentId", "serviceId", price, duration_minutes)
           VALUES ($1, $2, $3, 100, 30)`,
          [owner.tenantId, apt.id, s],
        );
      }
      return apt.id;
    };
    both = await mkAppointment(10, [svcA, svcB]);
    onlyC = await mkAppointment(11, [svcC]);
  }, 90_000);

  afterAll(async () => {
    const ds = e2e.dataSource;
    await ds.query(`DELETE FROM appointment_services WHERE "tenantId" = $1`, [
      owner.tenantId,
    ]);
    await ds.query(`DELETE FROM services WHERE "tenantId" = $1`, [
      owner.tenantId,
    ]);
    await cleanupTenant(e2e, owner.tenantId);
    await e2e.app.close();
  }, 60_000);

  const list = (serviceIds?: string[]) =>
    service.findAll(
      owner.tenantId,
      { page: 1, limit: 50, serviceIds } as never,
      { id: owner.userId, permissions: ['*', 'appointments.read'] },
    );
  const serviceIdsOf = (a: Appointment) =>
    (a.services ?? []).map((s) => s.service.id).sort();

  it('control: with no filter every appointment reports all of its services', async () => {
    const { data } = await list();
    const mine = data.find((a) => a.id === both)!;
    expect(serviceIdsOf(mine)).toEqual([svcA, svcB].sort());
  });

  it('filtering by one service returns the matching appointment WITH ALL its services', async () => {
    const { data, total } = await list([svcA]);
    expect(data.map((a) => a.id)).toEqual([both]);
    expect(total).toBe(1);
    expect(serviceIdsOf(data[0])).toEqual([svcA, svcB].sort());
  });

  it('filtering by several services returns each match once, still complete', async () => {
    const { data, total } = await list([svcA, svcB]);
    expect(data.map((a) => a.id)).toEqual([both]);
    expect(total).toBe(1);
    expect(serviceIdsOf(data[0])).toEqual([svcA, svcB].sort());
  });

  it('a filter matching two different appointments returns both', async () => {
    const { data, total } = await list([svcA, svcC]);
    expect(data.map((a) => a.id).sort()).toEqual([both, onlyC].sort());
    expect(total).toBe(2);
  });
});
