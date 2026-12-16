/**
 * Service offers (promotional prices) — booking → invoice → sale, end to end,
 * on a REAL Postgres (`SeedDataSource` / `DATABASE_URL`; run on a scratch DB).
 *
 * Drives the production code, not copies of it:
 *  - `ServiceService.applyPromotion`  (the create/update validation),
 *  - `AppointmentService.loadServices` / `persistServices` /
 *    `computeWindowAndTotal`          (the server-side price decision at booking),
 *  - `issueInvoiceForAppointment` / `buildVisitInvoiceDraft` (the invoice),
 *  - `recordSaleForCompletedVisit`    (the sales ledger).
 *
 * The price is ALWAYS derived by the backend: no booking input carries a price
 * (asserted against the DTO whitelist), and the original price is never touched.
 */
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { SeedDataSource } from '../../seed/data-source';
import { AppointmentWriteSupport } from '../appointment/appointment-write-support';
import { ServiceService } from './service.service';
import { effectivePriceSql, resolveEffectivePrice } from './service-pricing';
import { issueInvoiceForAppointment } from '../payments/invoice-collection';
import { recordSaleForCompletedVisit } from '../consultation-sales/consultation-sales.service';
import { CreateAppointmentDto } from '../appointment/dto/create-appointment.dto';
import { CreateServiceDto } from './dto/create-service.dto';
import { AppError } from '../../common/errors';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { User } from '../../entities/Auth&RBAC/User';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { Customer } from '../../entities/CRM/Customer';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Service } from '../../entities/Services/Service';
import {
  AppointmentSource,
  AppointmentStatus,
  TenantApprovalStatus,
} from '../../entities/enums';
import { InvoiceSource } from '../../entities/enums';

jest.setTimeout(180_000);

const HOUR = 3_600_000;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();

describe('Service offers → invoice → sale — real Postgres', () => {
  let ds: DataSource;
  const tenants: string[] = [];
  let tenantId: string;
  let branchId: string;
  let staffId: string;
  let userId: string;
  let customerId: string;
  const suffix = randomUUID().slice(0, 8);
  let slot = 0;
  const r = <T extends object>(e: new () => T) => ds.getRepository(e);

  // Production methods, reached without the heavy constructor graph (the
  // booking pricing helpers live in AppointmentWriteSupport, audit P-03).
  const appts = Object.create(AppointmentWriteSupport.prototype) as Record<
    string,
    (...a: unknown[]) => unknown
  >;
  const svcSvc = Object.create(ServiceService.prototype) as {
    applyPromotion: (s: Service, d: object, branchPriced: boolean) => void;
  };

  const mkService = async (
    name: string,
    base: number | null,
    offer?: { price: number; startMs: number; endMs: number },
  ) => {
    const s = r(Service).create({
      tenant: { id: tenantId } as Tenant,
      name: `${name} ${suffix}`,
      public_slug: `offer-${name}-${suffix}`,
      duration_minutes: 30,
      base_price: base as number,
    });
    if (offer) {
      svcSvc.applyPromotion(
        s,
        {
          promoPrice: offer.price,
          promoStartsAt: iso(offer.startMs),
          promoEndsAt: iso(offer.endMs),
        },
        false,
      );
    }
    return (await r(Service).save(s)).id;
  };

  /** Books a visit through the production pricing path, completes it, records the sale, issues the invoice. */
  const book = async (serviceIds: string[]) =>
    ds.transaction(async (m) => {
      const priced = (await appts.loadServices(
        m,
        tenantId,
        branchId,
        serviceIds,
      )) as unknown[];
      const start = new Date(Date.now() + (24 + 2 * slot++) * HOUR); // distinct slot per visit
      const { endAt, totalAmount } = appts.computeWindowAndTotal(
        start,
        priced,
      ) as { endAt: Date; totalAmount: number };
      const a = await m.getRepository(Appointment).save(
        m.getRepository(Appointment).create({
          tenant: { id: tenantId } as Tenant,
          branch: { id: branchId } as Branch,
          customer: { id: customerId } as Customer,
          staff: { id: staffId } as StaffProfile,
          start_at: start,
          end_at: endAt,
          status: AppointmentStatus.COMPLETED,
          total_amount: totalAmount,
          currency: 'SAR',
          source: AppointmentSource.PLATFORM,
          completed_at: new Date(),
        }),
      );
      await appts.persistServices(m, tenantId, a, priced);
      return a.id;
    });

  const invoiceItems = async (appointmentId: string) =>
    ds.query(
      `SELECT ii.unit_price::float AS unit, ii.original_unit_price::float AS original
         FROM invoice_items ii JOIN invoices i ON i.id = ii."invoiceId"
        WHERE i."appointmentId" = $1 ORDER BY ii.id`,
      [appointmentId],
    );
  const invoiceOf = async (appointmentId: string) =>
    (
      await ds.query(
        `SELECT total_amount::float AS total, subtotal_amount::float AS subtotal,
                discount_amount::float AS discount FROM invoices WHERE "appointmentId" = $1`,
        [appointmentId],
      )
    )[0];
  const saleOf = async (appointmentId: string) =>
    (
      await ds.query(
        `SELECT amount::float AS amount, original_amount::float AS original
           FROM consultation_sales WHERE "appointmentId" = $1`,
        [appointmentId],
      )
    )[0];
  const issueAndRecord = async (appointmentId: string) => {
    await ds.transaction(async (m) => {
      await recordSaleForCompletedVisit(m, tenantId, appointmentId, userId);
      await issueInvoiceForAppointment(m, {
        tenantId,
        appointmentId,
        source: InvoiceSource.VISIT,
        actorUserId: userId,
      });
    });
  };

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    const t = await r(Tenant).save(
      r(Tenant).create({
        name: `Offer ${suffix}`,
        slug: `offer-${suffix}`,
        contact_email: `offer-${suffix}@example.test`,
        contact_phone: '+966500000001',
        approval_status: TenantApprovalStatus.APPROVED,
        is_active: true,
      }),
    );
    tenantId = t.id;
    tenants.push(t.id);
    await r(TenantSetting).save(
      r(TenantSetting).create({
        tenant: { id: t.id } as Tenant,
        currency: 'SAR',
      }),
    );
    branchId = (
      await r(Branch).save(
        r(Branch).create({
          tenant: { id: t.id } as Tenant,
          name: 'Offer Branch',
          phone: '+966112222222',
          timezone: 'Asia/Riyadh',
        }),
      )
    ).id;
    const mkUser = (tag: string) =>
      r(User).save(
        r(User).create({
          tenant: { id: t.id } as Tenant,
          email: `offer-${tag}-${suffix}@example.test`,
          full_name: `Dr ${tag}`,
          is_active: true,
        }),
      );
    userId = (await mkUser('rec')).id;
    staffId = (
      await r(StaffProfile).save(
        r(StaffProfile).create({
          user: { id: (await mkUser('doc')).id } as User,
          tenant: { id: t.id } as Tenant,
          public_slug: `offer-doc-${suffix}`,
        }),
      )
    ).id;
    customerId = (
      await r(Customer).save(
        r(Customer).create({
          tenant: { id: t.id } as Tenant,
          full_name: 'Offer Patient',
          phone: `+96650${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
          email: `offer-p-${suffix}@example.test`,
        }),
      )
    ).id;
  });

  afterAll(async () => {
    for (const tid of [...tenants].reverse()) {
      const qr = ds.createQueryRunner();
      await qr.query(`SET session_replication_role = 'replica'`);
      for (const table of [
        'consultation_sales',
        'invoice_items',
        'invoices',
        'appointment_services',
        'appointments',
        'services',
        'customers',
        'staff_profiles',
        'users',
        'branches',
      ]) {
        await qr
          .query(
            `DELETE FROM ${table} WHERE "tenantId" = $1`,
            [tid],
          )
          .catch(() => undefined);
      }
      await qr.query(`DELETE FROM tenants WHERE id = $1`, [tid]);
      await qr.release();
    }
    await ds.destroy();
  });

  // 1 ────────────────────────────────────────────────────────────────────────
  it('1. no offer: invoice and sale carry the original price, no discount', async () => {
    const svc = await mkService('plain', 200);
    const a = await book([svc]);
    await issueAndRecord(a);
    expect(await invoiceItems(a)).toEqual([{ unit: 200, original: null }]);
    expect(await invoiceOf(a)).toEqual({ total: 200, subtotal: 200, discount: 0 });
    expect((await saleOf(a)).amount).toBe(200);
  });

  // 2 ────────────────────────────────────────────────────────────────────────
  it('2. offer that starts in the future: original price now, offer not applied', async () => {
    const svc = await mkService('future', 200, {
      price: 120,
      startMs: 2 * HOUR,
      endMs: 5 * HOUR,
    });
    const a = await book([svc]);
    await issueAndRecord(a);
    expect(await invoiceItems(a)).toEqual([{ unit: 200, original: null }]);
    expect((await saleOf(a)).amount).toBe(200);
    // …and the offer is recorded, untouched, for when it starts.
    const [row] = await ds.query(
      `SELECT base_price::float AS base, promo_price::float AS promo FROM services WHERE id = $1`,
      [svc],
    );
    expect(row).toEqual({ base: 200, promo: 120 });
  });

  // 3 + 6 + 8 ──────────────────────────────────────────────────────────────────
  it('3/6/8. active offer: invoice during the offer and the sales record both use the offer price; the original stays visible and unchanged', async () => {
    const svc = await mkService('active', 200, {
      price: 150,
      startMs: -HOUR,
      endMs: HOUR,
    });
    const a = await book([svc]);
    await issueAndRecord(a);
    expect(await invoiceItems(a)).toEqual([{ unit: 150, original: 200 }]);
    expect(await invoiceOf(a)).toEqual({ total: 150, subtotal: 200, discount: 50 });
    expect(await saleOf(a)).toEqual({ amount: 150, original: 200 });
    const [row] = await ds.query(
      `SELECT base_price::float AS base FROM services WHERE id = $1`,
      [svc],
    );
    expect(row.base).toBe(200); // applying an offer never rewrites the original price
  });

  // 4 + 7 ──────────────────────────────────────────────────────────────────────
  it('4/7. expired offer: a booking made after the window is priced and invoiced at the original price', async () => {
    const svc = await mkService('expired', 200, {
      price: 150,
      startMs: -HOUR,
      endMs: HOUR,
    });
    // The window is over (moved into the past after being valid, as time would).
    await ds.query(
      `UPDATE services SET promo_starts_at = now() - interval '3 hours',
              promo_ends_at = now() - interval '1 hour' WHERE id = $1`,
      [svc],
    );
    const a = await book([svc]);
    await issueAndRecord(a);
    expect(await invoiceItems(a)).toEqual([{ unit: 200, original: null }]);
    expect((await saleOf(a)).amount).toBe(200);
  });

  it('7b. a visit booked INSIDE the window keeps its agreed offer price when the invoice is issued after the offer ended', async () => {
    const svc = await mkService('agreed', 200, {
      price: 150,
      startMs: -HOUR,
      endMs: HOUR,
    });
    const a = await book([svc]);
    await ds.query(
      `UPDATE services SET promo_starts_at = now() - interval '3 hours',
              promo_ends_at = now() - interval '1 hour' WHERE id = $1`,
      [svc],
    );
    await issueAndRecord(a);
    expect(await invoiceItems(a)).toEqual([{ unit: 150, original: 200 }]);
    expect((await saleOf(a)).amount).toBe(150);
  });

  it('boundaries (as stored by Postgres): the offer applies at exactly its start instant and not at exactly its end instant', async () => {
    const svc = await mkService('edge', 200, {
      price: 150,
      startMs: -HOUR,
      endMs: HOUR,
    });
    const row = (await r(Service).findOneByOrFail({ id: svc })) as Service;
    const start = new Date(row.promo_starts_at as Date);
    const end = new Date(row.promo_ends_at as Date);
    const at = (d: Date) => resolveEffectivePrice(row, d).effectivePrice;
    expect(at(new Date(start.getTime() - 1))).toBe(200);
    expect(at(start)).toBe(150);
    expect(at(new Date(end.getTime() - 1))).toBe(150);
    expect(at(end)).toBe(200);
    // The SQL twin used by catalogue listings agrees on both instants.
    const sqlAt = async (d: Date) =>
      (
        await ds.query(
          `SELECT ${effectivePriceSql('s', '$2::timestamptz')}::float AS p FROM services s WHERE s.id = $1`,
          [svc, d.toISOString()],
        )
      )[0].p;
    expect(await sqlAt(start)).toBe(150);
    expect(await sqlAt(end)).toBe(200);
  });

  // 5 ────────────────────────────────────────────────────────────────────────
  it('5. an offer with no start and/or end date is refused (an offer needs a price AND a full window)', () => {
    const base = () =>
      Object.assign(new Service(), { base_price: 200, pricing_type: 'FIXED' });
    for (const dto of [
      { promoPrice: 150 },
      { promoPrice: 150, promoStartsAt: iso(-HOUR) },
      { promoPrice: 150, promoEndsAt: iso(HOUR) },
      { promoStartsAt: iso(-HOUR), promoEndsAt: iso(HOUR) },
    ]) {
      expect(() => svcSvc.applyPromotion(base(), dto, false)).toThrow(AppError);
    }
    // Not below the original / not positive / ends in the past are refused too.
    for (const dto of [
      { promoPrice: 200, promoStartsAt: iso(-HOUR), promoEndsAt: iso(HOUR) },
      { promoPrice: 0, promoStartsAt: iso(-HOUR), promoEndsAt: iso(HOUR) },
      { promoPrice: 100, promoStartsAt: iso(-3 * HOUR), promoEndsAt: iso(-HOUR) },
      { promoPrice: 100, promoStartsAt: iso(HOUR), promoEndsAt: iso(-HOUR) },
    ]) {
      expect(() => svcSvc.applyPromotion(base(), dto, false)).toThrow(AppError);
    }
  });

  // 9 ────────────────────────────────────────────────────────────────────────
  it('9. the price cannot be manipulated from the frontend: no booking input carries a price, and a forged price is rejected by the whitelist', async () => {
    const forged = plainToInstance(CreateAppointmentDto, {
      customerId,
      staffId,
      branchId,
      startAt: iso(HOUR),
      serviceIds: [randomUUID()],
      totalAmount: 1,
      price: 1,
      unitPrice: 1,
    } as object);
    const errors = await validate(forged, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    const rejected = errors.flatMap((e) => Object.keys(e.constraints ?? {}));
    expect(rejected).toContain('whitelistValidation');
    const props = errors.map((e) => e.property);
    expect(props).toEqual(expect.arrayContaining(['totalAmount']));
  });

  it('a service with a branch price ignores the offer (decision D3) and the create DTO cannot smuggle the promo flag', async () => {
    const svc = await mkService('branchy', 200, {
      price: 150,
      startMs: -HOUR,
      endMs: HOUR,
    });
    await ds.query(
      `INSERT INTO service_prices ("tenantId", "serviceId", "branchId", price, is_active)
       VALUES ($1, $2, $3, 180, true)`,
      [tenantId, svc, branchId],
    );
    const [p] = (await appts.loadServices(ds.manager, tenantId, branchId, [
      svc,
    ])) as { price: number; originalPrice: number }[];
    expect(p).toMatchObject({ price: 180, originalPrice: 180 });
    const dto = plainToInstance(CreateServiceDto, {
      name: 'x',
      durationMinutes: 10,
      basePrice: 10,
      promo_ended_processed_at: new Date(),
    } as object);
    const errs = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    expect(errs.length).toBeGreaterThan(0);
  });
});
