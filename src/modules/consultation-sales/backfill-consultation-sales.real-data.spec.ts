/**
 * `scripts/backfill-consultation-sales.ts` against REAL Postgres: dry run writes
 * nothing, apply writes only provable consultations (original start time kept,
 * payment date never used), re-running is a no-op, and rollback removes only
 * the rows the script wrote.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { User } from '../../entities/Auth&RBAC/User';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { Customer } from '../../entities/CRM/Customer';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Payment } from '../../entities/Payments/Payment';
import {
  AppointmentPaymentStatus,
  AppointmentSource,
  AppointmentStatus,
  PaymentStatus,
  TenantApprovalStatus,
} from '../../entities/enums';

jest.setTimeout(180_000);

const SCRIPT = join(
  __dirname,
  '..',
  '..',
  '..',
  'scripts',
  'backfill-consultation-sales.ts',
);

describe('backfill-consultation-sales script — real Postgres', () => {
  let ds: DataSource;
  let tenantId: string;
  let branchId: string;
  let staffId: string;
  let customerId: string;
  let startedId: string;
  let startedThenCancelledId: string;
  let completedNoStartId: string;
  let confirmedPaidId: string;
  let alreadyId: string;
  const suffix = randomUUID().slice(0, 8);
  const STARTED_AT = new Date('2031-03-05T07:15:00.000Z');
  const r = <T extends object>(e: new () => T) => ds.getRepository(e);

  const run = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [
        '-r',
        'ts-node/register/transpile-only',
        '-r',
        'tsconfig-paths/register',
        SCRIPT,
        '--tenant',
        tenantId,
        ...args,
      ],
      {
        encoding: 'utf8',
        env: process.env,
        cwd: join(__dirname, '..', '..', '..'),
      },
    );
  const count = async (extra = '') =>
    Number(
      (
        await ds.query(
          `SELECT COUNT(*)::int n FROM consultation_sales WHERE "tenantId" = $1 ${extra}`,
          [tenantId],
        )
      )[0].n,
    );

  let slot = 0;
  const mkAppt = async (status: AppointmentStatus, total: number) => {
    const start = new Date(Date.UTC(2031, 2, 5, 8 + slot++));
    return (
      await r(Appointment).save(
        r(Appointment).create({
          tenant: { id: tenantId } as Tenant,
          branch: { id: branchId } as Branch,
          customer: { id: customerId } as Customer,
          staff: { id: staffId } as StaffProfile,
          start_at: start,
          end_at: new Date(start.getTime() + 30 * 60_000),
          status,
          payment_status: AppointmentPaymentStatus.UNPAID,
          total_amount: total,
          currency: 'SAR',
          source: AppointmentSource.MANUAL,
        }),
      )
    ).id;
  };
  const log = (
    appointmentId: string,
    status: string,
    at: Date,
    by: string | null,
  ) =>
    ds.query(
      `INSERT INTO appointment_status_logs ("tenantId","appointmentId",status,triggered_by,created_at)
       VALUES ($1,$2,$3,$4,$5::timestamptz AT TIME ZONE 'UTC')`,
      [tenantId, appointmentId, status, by, at.toISOString()],
    );

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    tenantId = (
      await r(Tenant).save(
        r(Tenant).create({
          name: `Backfill ${suffix}`,
          slug: `backfill-${suffix}`,
          contact_email: `backfill-${suffix}@example.test`,
          approval_status: TenantApprovalStatus.APPROVED,
          is_active: true,
        }),
      )
    ).id;
    branchId = (
      await r(Branch).save(
        r(Branch).create({
          tenant: { id: tenantId } as Tenant,
          name: 'B',
          timezone: 'Asia/Riyadh',
        }),
      )
    ).id;
    const user = await r(User).save(
      r(User).create({
        tenant: { id: tenantId } as Tenant,
        email: `backfill-${suffix}@example.test`,
        full_name: 'Dr',
        is_active: true,
      }),
    );
    staffId = (
      await r(StaffProfile).save(
        r(StaffProfile).create({
          user: { id: user.id } as User,
          tenant: { id: tenantId } as Tenant,
          public_slug: `backfill-${suffix}`,
        }),
      )
    ).id;
    customerId = (
      await r(Customer).save(
        r(Customer).create({
          tenant: { id: tenantId } as Tenant,
          full_name: 'P',
          phone: `+96650${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
          email: `backfill-p-${suffix}@example.test`,
        }),
      )
    ).id;

    // 1. started, later completed — a real consultation.
    startedId = await mkAppt(AppointmentStatus.COMPLETED, 120);
    await log(startedId, 'CONFIRMED', new Date('2031-03-05T06:00:00Z'), null);
    await log(startedId, 'IN_PROGRESS', STARTED_AT, user.id);
    await log(
      startedId,
      'COMPLETED',
      new Date('2031-03-05T08:00:00Z'),
      user.id,
    );
    // Paid long AFTER the start: the payment date must never become the sale date.
    await r(Payment).save(
      r(Payment).create({
        tenant: { id: tenantId } as Tenant,
        branch: { id: branchId } as Branch,
        appointment: { id: startedId } as Appointment,
        amount: 120,
        currency: 'SAR',
        status: PaymentStatus.PAID,
        paid_at: new Date('2031-04-20T10:00:00Z'),
      }),
    );
    // 2. started then cancelled — it did start, so it counts (same as live behaviour).
    startedThenCancelledId = await mkAppt(AppointmentStatus.CANCELLED, 55);
    await log(
      startedThenCancelledId,
      'IN_PROGRESS',
      new Date('2031-03-06T07:00:00Z'),
      null,
    );
    await log(
      startedThenCancelledId,
      'CANCELLED',
      new Date('2031-03-06T07:10:00Z'),
      null,
    );
    // 3. completed with NO start evidence — must NOT be invented.
    completedNoStartId = await mkAppt(AppointmentStatus.COMPLETED, 300);
    await log(
      completedNoStartId,
      'COMPLETED',
      new Date('2031-03-07T09:00:00Z'),
      null,
    );
    // 4. confirmed + paid but never started — payment alone is not a sale.
    confirmedPaidId = await mkAppt(AppointmentStatus.CONFIRMED, 70);
    await r(Payment).save(
      r(Payment).create({
        tenant: { id: tenantId } as Tenant,
        branch: { id: branchId } as Branch,
        appointment: { id: confirmedPaidId } as Appointment,
        amount: 70,
        currency: 'SAR',
        status: PaymentStatus.PAID,
        paid_at: new Date('2031-03-08T10:00:00Z'),
      }),
    );
    // 5. already has a live-written row — must never be duplicated or touched.
    alreadyId = await mkAppt(AppointmentStatus.IN_PROGRESS, 40);
    await log(alreadyId, 'IN_PROGRESS', new Date('2031-03-09T07:00:00Z'), null);
    await ds.query(
      `INSERT INTO consultation_sales ("tenantId","branchId","appointmentId",amount,currency,source_channel,recognized_at)
       VALUES ($1,$2,$3,40,'SAR','MANUAL',$4)`,
      [tenantId, branchId, alreadyId, new Date('2031-03-09T07:00:01Z')],
    );
  });

  afterAll(async () => {
    for (const t of [
      'consultation_sales',
      'payments',
      'appointment_status_logs',
      'appointments',
      'customers',
      'staff_profiles',
      'users',
      'branches',
    ]) {
      await ds.query(`DELETE FROM ${t} WHERE "tenantId" = $1`, [tenantId]);
    }
    await ds.query(`DELETE FROM tenants WHERE id = $1`, [tenantId]);
    await ds.destroy();
  });

  it('DRY RUN (default) reports the expected rows and writes nothing', async () => {
    const out = run();
    expect(out).toContain('DRY RUN');
    expect(out).toContain('rows=2'); // started + started-then-cancelled
    expect(out).toContain('amount=175.00'); // 120 + 55 — not the 300 completed-no-start
    expect(out).toMatch(/NOT backfilled .*: 1/); // the completed-without-start booking
    expect(await count()).toBe(1); // only the pre-existing live row
  });

  it('APPLY writes exactly the provable consultations, with the ORIGINAL start time, never the payment date', async () => {
    const out = run('--apply');
    expect(out).toContain('Written: 2 row(s)');
    expect(await count(`AND backfilled = true`)).toBe(2);
    const [row] = await ds.query(
      `SELECT recognized_at, amount, backfilled, recognized_by_user_id FROM consultation_sales WHERE "appointmentId" = $1`,
      [startedId],
    );
    expect(new Date(row.recognized_at).toISOString()).toBe(
      STARTED_AT.toISOString(),
    );
    expect(Number(row.amount)).toBe(120);
    expect(row.recognized_by_user_id).not.toBeNull();
    // Never invented / never from payment alone:
    for (const id of [completedNoStartId, confirmedPaidId]) {
      expect(await count(`AND "appointmentId" = '${id}'`)).toBe(0);
    }
    // The live-written row is untouched.
    const [live] = await ds.query(
      `SELECT backfilled, recognized_at FROM consultation_sales WHERE "appointmentId" = $1`,
      [alreadyId],
    );
    expect(live.backfilled).toBe(false);
    expect(new Date(live.recognized_at).toISOString()).toBe(
      '2031-03-09T07:00:01.000Z',
    );
  });

  it('re-running is a no-op (no duplicates)', async () => {
    const out = run('--apply');
    expect(out).toContain('Written: 0 row(s)');
    expect(await count()).toBe(3);
  });

  it('ROLLBACK dry-run changes nothing; --apply removes only backfilled rows', async () => {
    expect(run('--rollback')).toContain(
      'Backfilled rows that would be removed: 2',
    );
    expect(await count()).toBe(3);
    run('--rollback', '--apply');
    expect(await count()).toBe(1);
    expect(await count(`AND "appointmentId" = '${alreadyId}'`)).toBe(1); // live row survives
  });
});
