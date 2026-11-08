/**
 * `scripts/backfill-consultation-sales.ts` against REAL Postgres (D1: a sale is
 * a COMPLETED visit): dry run writes nothing; apply writes only completed,
 * positive-value visits with a provable completion date (completed_at, else
 * the COMPLETED status log; payment date never used; insured visits included);
 * re-running is a no-op; rollback removes only the rows the script wrote.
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
  let completedId: string;
  let completedLogOnlyId: string;
  let completedNoDateId: string;
  let insuredId: string;
  let zeroValueId: string;
  let startedThenCancelledId: string;
  let confirmedPaidId: string;
  let alreadyId: string;
  const suffix = randomUUID().slice(0, 8);
  const COMPLETED_AT = new Date('2031-03-05T08:40:00.000Z');
  const LOGGED_AT = new Date('2031-03-07T09:00:00.000Z');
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
  const mkAppt = async (
    status: AppointmentStatus,
    total: number,
    o: { completedAt?: Date; paymentStatus?: AppointmentPaymentStatus } = {},
  ) => {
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
          payment_status: o.paymentStatus ?? AppointmentPaymentStatus.UNPAID,
          total_amount: total,
          completed_at: o.completedAt ?? null,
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

    // 1. completed with an exact completed_at — a sale dated by it.
    completedId = await mkAppt(AppointmentStatus.COMPLETED, 120, {
      completedAt: COMPLETED_AT,
    });
    await log(
      completedId,
      'IN_PROGRESS',
      new Date('2031-03-05T07:15:00Z'),
      user.id,
    );
    await log(
      completedId,
      'COMPLETED',
      new Date('2031-03-05T08:41:00Z'),
      user.id,
    );
    // Paid long AFTER completion: the payment date must never become the sale date.
    await r(Payment).save(
      r(Payment).create({
        tenant: { id: tenantId } as Tenant,
        branch: { id: branchId } as Branch,
        appointment: { id: completedId } as Appointment,
        amount: 120,
        currency: 'SAR',
        status: PaymentStatus.PAID,
        paid_at: new Date('2031-04-20T10:00:00Z'),
      }),
    );
    // 2. legacy: completed, no completed_at, but a COMPLETED status log.
    completedLogOnlyId = await mkAppt(AppointmentStatus.COMPLETED, 300);
    await log(completedLogOnlyId, 'COMPLETED', LOGGED_AT, user.id);
    // 3. completed with NO completion evidence at all — must NOT be invented.
    completedNoDateId = await mkAppt(AppointmentStatus.COMPLETED, 999);
    // 4. insured and completed — still a sale (user decision 2026-11-08).
    insuredId = await mkAppt(AppointmentStatus.COMPLETED, 80, {
      completedAt: new Date('2031-03-08T08:00:00Z'),
      paymentStatus: AppointmentPaymentStatus.INSURANCE,
    });
    // 5. completed with no value — not a sale.
    zeroValueId = await mkAppt(AppointmentStatus.COMPLETED, 0, {
      completedAt: new Date('2031-03-08T09:00:00Z'),
    });
    // 6. started then cancelled — never completed, not a sale.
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
    // 7. confirmed + paid but never completed — payment alone is not a sale.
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
    // 8. already has a live-written row — must never be duplicated or touched.
    alreadyId = await mkAppt(AppointmentStatus.COMPLETED, 40, {
      completedAt: new Date('2031-03-09T07:00:00Z'),
    });
    await ds.query(
      `INSERT INTO consultation_sales ("tenantId","branchId","appointmentId",amount,currency,source_channel,recognized_at,source)
       VALUES ($1,$2,$3,40,'SAR','MANUAL',$4,'CONSULTATION_COMPLETED')`,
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
    expect(out).toContain('rows=3'); // completed + log-only + insured
    expect(out).toContain('amount=500.00'); // 120 + 300 + 80
    expect(out).toContain('insured=1');
    expect(out).toContain('dated-from-status-log=1');
    expect(out).toMatch(/no completion date .*: 1/);
    expect(out).toMatch(/no positive value .*: 1/);
    expect(await count()).toBe(1); // only the pre-existing live row
  });

  it('APPLY writes exactly the completed sales, dated by completion, never the payment date', async () => {
    const out = run('--apply');
    expect(out).toContain('Written: 3 row(s)');
    expect(await count(`AND backfilled = true`)).toBe(3);
    const [row] = await ds.query(
      `SELECT recognized_at, amount, source, recognized_by_user_id FROM consultation_sales WHERE "appointmentId" = $1`,
      [completedId],
    );
    expect(new Date(row.recognized_at).toISOString()).toBe(
      COMPLETED_AT.toISOString(),
    );
    expect(Number(row.amount)).toBe(120);
    expect(row.source).toBe('CONSULTATION_COMPLETED');
    expect(row.recognized_by_user_id).not.toBeNull();
    const [legacy] = await ds.query(
      `SELECT recognized_at FROM consultation_sales WHERE "appointmentId" = $1`,
      [completedLogOnlyId],
    );
    expect(new Date(legacy.recognized_at).toISOString()).toBe(
      LOGGED_AT.toISOString(),
    );
    expect(await count(`AND "appointmentId" = '${insuredId}'`)).toBe(1);
    // Never invented / never a non-sale:
    for (const id of [
      completedNoDateId,
      zeroValueId,
      startedThenCancelledId,
      confirmedPaidId,
    ]) {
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
    expect(await count()).toBe(4);
  });

  it('ROLLBACK dry-run changes nothing; --apply removes only backfilled rows', async () => {
    expect(run('--rollback')).toContain(
      'Backfilled rows that would be removed: 3',
    );
    expect(await count()).toBe(4);
    run('--rollback', '--apply');
    expect(await count()).toBe(1);
    expect(await count(`AND "appointmentId" = '${alreadyId}'`)).toBe(1); // live row survives
  });
});
