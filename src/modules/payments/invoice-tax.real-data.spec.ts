/**
 * Spec 021, phase 3 — VAT on invoices against REAL Postgres: the three issue paths, the per-clinic
 * switch, the frozen buyer identity, the database constraints and the tax-profile versions. Needs a
 * migrated Postgres via `SeedDataSource` (`DATABASE_URL`) — never the dev or production database.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { Customer } from '../../entities/CRM/Customer';
import { Service } from '../../entities/Services/Service';
import { TenantTaxProfileVersion } from '../../entities/Payments/TenantTaxProfileVersion';
import { InvoiceSource, TenantApprovalStatus } from '../../entities/enums';
import { FieldCipherRegistry } from '../../common/crypto/field-cipher.registry';
import { ErrorCode } from '../../common/errors';
import { infraUnavailable } from '../../../test/utils/require-infra';
import {
  issueInvoiceForAppointment,
  issueInvoiceForStandalonePayment,
} from './invoice-collection';
import { InvoiceDocumentService } from './invoice-document.service';
import { InvoiceItemService } from './invoice-item.service';
import { InvoiceService } from './invoice.service';
import { TaxProfileService } from './tax-profile.service';
import { UpdateTaxProfileDto } from './dto/update-tax-profile.dto';
import { InvoiceItem } from '../../entities/Payments/InvoiceItem';
import { Invoice } from '../../entities/Payments/Invoice';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';

const registered: UpdateTaxProfileDto = {
  vatRegistered: true,
  vatNumber: '300000000000003',
  vatEffectiveFrom: '2020-01-01',
  legalNameAr: 'شركة الاختبار الطبية',
  crNumber: '1010010000',
  buildingNumber: '1234',
  street: 'King Fahd Road',
  district: 'Al Olaya',
  city: 'Riyadh',
  postalCode: '12345',
};

describe('VAT on invoices — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let userId = '';
  const activity = { record: jest.fn().mockResolvedValue(undefined) };
  let profiles: TaxProfileService;
  let invoices: InvoiceService;
  let documents: InvoiceDocumentService;
  let slot = 0;

  /** A stand-in cipher, so "encrypted at rest" is observable. */
  const cipher = {
    encrypt: (v: string | null | undefined) =>
      v == null ? v : `sealed:${Buffer.from(v).toString('base64')}`,
    decrypt: (v: string | null | undefined) =>
      v?.startsWith('sealed:')
        ? Buffer.from(v.slice(7), 'base64').toString()
        : v,
  };

  interface Clinic {
    tenantId: string;
    branchId: string;
    staffId: string;
    standard: string;
    healthcare: string;
    citizen: string;
    resident: string;
  }

  const insert = async (sql: string, params: unknown[]) =>
    (await ds.query(`${sql} RETURNING id`, params))[0].id as string;

  async function mkClinic(): Promise<Clinic> {
    const suffix = randomUUID().slice(0, 8);
    const tenantId = await insert(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active)
       VALUES ($1,$2,$3,$4,true)`,
      [
        `Vat ${suffix}`,
        `vat-${suffix}`,
        `vat-${suffix}@example.test`,
        TenantApprovalStatus.APPROVED,
      ],
    );
    const branchId = await insert(
      `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1,'Main','Asia/Riyadh',true)`,
      [tenantId],
    );
    const doctor = await insert(
      `INSERT INTO users ("tenantId", email, full_name, password_hash) VALUES ($1,$2,'Doctor','x')`,
      [tenantId, `doc-${suffix}@example.test`],
    );
    const staffId = await insert(
      `INSERT INTO staff_profiles ("tenantId", user_id, public_slug) VALUES ($1,$2,$3)`,
      [tenantId, doctor, `doc-${suffix}`],
    );
    const mkService = async (name: string, treatment: string) =>
      (
        await ds.getRepository(Service).save(
          ds.getRepository(Service).create({
            tenant: { id: tenantId } as Tenant,
            name,
            public_slug: `${name}-${suffix}`.toLowerCase(),
            duration_minutes: 30,
            tax_treatment: treatment as 'STANDARD',
          }),
        )
      ).id;
    const mkCustomer = async (
      type: 'NATIONAL_ID' | 'IQAMA',
      nationalId: string,
      phone: string,
    ) =>
      (
        await ds.getRepository(Customer).save(
          ds.getRepository(Customer).create({
            tenant: { id: tenantId } as Tenant,
            full_name: `Patient ${type}`,
            phone,
            national_id: nationalId,
            national_id_type: type,
          }),
        )
      ).id;
    return {
      tenantId,
      branchId,
      staffId,
      standard: await mkService('Dressing', 'STANDARD'),
      healthcare: await mkService('Checkup', 'ZERO_HEALTHCARE_CITIZEN'),
      citizen: await mkCustomer('NATIONAL_ID', '1012345678', '+966500000001'),
      resident: await mkCustomer('IQAMA', '2012345678', '+966500000002'),
    };
  }

  async function setCurrency(clinic: Clinic, currency: string) {
    const repo = ds.getRepository(TenantSetting);
    const where = { tenant: { id: clinic.tenantId } };
    const existing = await repo.findOne({ where });
    await repo.save({ ...(existing ?? repo.create(where)), currency });
  }

  async function enable(clinic: Clinic, dto: UpdateTaxProfileDto = registered) {
    await profiles.update(clinic.tenantId, dto, userId);
    await ds.query(
      `UPDATE tenant_tax_profiles SET vat_invoicing_enabled = true WHERE "tenantId" = $1`,
      [clinic.tenantId],
    );
  }

  async function mkVisit(
    clinic: Clinic,
    customerId: string,
    total: number,
    lines: Array<[string, number]>,
  ) {
    const hours = ++slot;
    const appointmentId = await insert(
      `INSERT INTO appointments ("tenantId","branchId","customerId","staffId", start_at, end_at,
                                 status, payment_status, total_amount, currency)
       VALUES ($1,$2,$3,$4, now() + $5::int * interval '1 hour',
               now() + $5::int * interval '1 hour' + interval '30 minutes',
               'COMPLETED','UNPAID',$6,'SAR')`,
      [
        clinic.tenantId,
        clinic.branchId,
        customerId,
        clinic.staffId,
        hours,
        total,
      ],
    );
    for (const [serviceId, price] of lines) {
      await ds.query(
        `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId",price,duration_minutes)
         VALUES ($1,$2,$3,$4,30)`,
        [clinic.tenantId, appointmentId, serviceId, price],
      );
    }
    return appointmentId;
  }

  const issueVisit = async (clinic: Clinic, appointmentId: string) =>
    (
      await ds.transaction((m) =>
        issueInvoiceForAppointment(m, {
          tenantId: clinic.tenantId,
          appointmentId,
          source: InvoiceSource.VISIT,
          actorUserId: null,
        }),
      )
    ).invoiceId;

  const row = async (invoiceId: string) =>
    (await ds.query(`SELECT * FROM invoices WHERE id = $1`, [invoiceId]))[0];
  const itemRows = (invoiceId: string) =>
    ds.query(
      `SELECT * FROM invoice_items WHERE "invoiceId" = $1 ORDER BY line_no`,
      [invoiceId],
    );

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
      await ds.query(`SELECT 1 FROM tenant_tax_profiles LIMIT 1`);
      available = true;
    } catch (e) {
      infraUnavailable('Migrated Postgres', (e as Error).message);
      return;
    }
    FieldCipherRegistry.set(cipher);
    userId = randomUUID();
    profiles = new TaxProfileService(ds, activity as never);
    const items = new InvoiceItemService(ds.getRepository(InvoiceItem));
    invoices = new InvoiceService(
      ds.getRepository(Invoice),
      ds.getRepository(TenantSetting),
      ds,
      items,
      { enqueueAnalyticsInvoiceDocument: jest.fn() } as never,
      { emit: jest.fn() } as never,
      activity as never,
      {
        incrementIfWithinLimit: jest.fn().mockResolvedValue({ applied: true }),
      } as never,
    );
    documents = new InvoiceDocumentService(
      ds.getRepository(Invoice),
      ds.getRepository(TenantSetting),
      items,
    );
  });

  afterAll(async () => {
    FieldCipherRegistry.clear();
    if (ds?.isInitialized) await ds.destroy();
  });

  const it_ = (name: string, body: () => Promise<void>) =>
    it(name, async () => {
      if (available) await body();
    });

  it_(
    'writes nothing while the clinic’s switch is off, even with a registered profile',
    async () => {
      const clinic = await mkClinic();
      await profiles.update(clinic.tenantId, registered, userId);
      const id = await issueVisit(
        clinic,
        await mkVisit(clinic, clinic.citizen, 115, [[clinic.standard, 115]]),
      );
      expect(await row(id)).toMatchObject({
        total_amount: '115.00',
        tax_profile_version_id: null,
        tax_total_amount: null,
        buyer_tax_snapshot: null,
      });
      expect((await itemRows(id))[0].tax_category).toBeNull();
    },
  );

  it_('writes nothing before the effective date', async () => {
    const clinic = await mkClinic();
    await enable(clinic, { ...registered, vatEffectiveFrom: '2999-01-01' });
    const id = await issueVisit(
      clinic,
      await mkVisit(clinic, clinic.citizen, 115, [[clinic.standard, 115]]),
    );
    expect((await row(id)).tax_profile_version_id).toBeNull();
  });

  it_(
    'takes VAT out of a visit total, spreading a booking-level discount over the lines',
    async () => {
      const clinic = await mkClinic();
      await enable(clinic);
      const id = await issueVisit(
        clinic,
        await mkVisit(clinic, clinic.resident, 207, [
          [clinic.standard, 115],
          [clinic.healthcare, 115],
        ]),
      );
      expect(await row(id)).toMatchObject({
        total_amount: '207.00',
        taxable_amount: '180.00',
        tax_total_amount: '27.00',
        payable_rounding_amount: '0.00',
        balance_due: '207.00',
      });
      const items = await itemRows(id);
      expect(items.map((i: any) => i.allocated_gross_amount)).toEqual([
        '103.50',
        '103.50',
      ]);
      // A resident pays the standard rate on healthcare too.
      expect(items.map((i: any) => i.tax_category)).toEqual(['S', 'S']);
      // The charged line prices are not rewritten.
      expect(items.map((i: any) => i.total_price)).toEqual([
        '115.00',
        '115.00',
      ]);
    },
  );

  it_(
    'zero-rates healthcare for a citizen and freezes their identity, encrypted and not selected',
    async () => {
      const clinic = await mkClinic();
      await enable(clinic);
      const id = await issueVisit(
        clinic,
        await mkVisit(clinic, clinic.citizen, 315, [
          [clinic.healthcare, 200],
          [clinic.standard, 115],
        ]),
      );
      const stored = await row(id);
      expect(stored).toMatchObject({
        taxable_amount: '300.00',
        tax_total_amount: '15.00',
      });
      expect(stored.buyer_tax_snapshot).toMatch(/^sealed:/);
      expect(stored.buyer_tax_snapshot).not.toContain('1012345678');
      expect(
        JSON.stringify(await invoices.getOne(clinic.tenantId, id)),
      ).not.toContain('1012345678');

      // The document prints what was frozen, whatever happens to the records afterwards.
      await ds.query(
        `UPDATE customers SET full_name = 'Renamed' WHERE id = $1`,
        [clinic.citizen],
      );
      await profiles.update(
        clinic.tenantId,
        { ...registered, legalNameAr: 'اسم جديد' },
        userId,
      );
      const data = await documents.buildDocumentData(clinic.tenantId, id);
      expect(data.patient?.name).toBe('Patient NATIONAL_ID');
      expect(data.tax).toMatchObject({
        sellerLegalNameAr: registered.legalNameAr,
        vatNumber: registered.vatNumber,
        buyerIdentityNumber: '1012345678',
        taxAmount: 15,
      });
      expect(data.tax!.lines.map((l) => l.grossAmount)).toEqual(
        data.items.map((i) => i.lineTotal),
      );
    },
  );

  it_('keeps no identity number when no line is zero-rated', async () => {
    const clinic = await mkClinic();
    await enable(clinic);
    const id = await issueVisit(
      clinic,
      await mkVisit(clinic, clinic.citizen, 115, [[clinic.standard, 115]]),
    );
    const sealed = (await row(id)).buyer_tax_snapshot as string;
    expect(JSON.parse(cipher.decrypt(sealed) as string)).toEqual({
      name: 'Patient NATIONAL_ID',
      identityType: null,
      identityNumber: null,
    });
  });

  it_(
    'balances an unrepresentable total and records a zero-fee visit as zero',
    async () => {
      const clinic = await mkClinic();
      await enable(clinic);
      const ten = await issueVisit(
        clinic,
        await mkVisit(clinic, clinic.resident, 10, [[clinic.standard, 10]]),
      );
      expect(await row(ten)).toMatchObject({
        taxable_amount: '8.70',
        tax_total_amount: '1.31',
        payable_rounding_amount: '-0.01',
      });
      const free = await issueVisit(
        clinic,
        await mkVisit(clinic, clinic.resident, 0, []),
      );
      expect(await row(free)).toMatchObject({ tax_total_amount: '0.00' });
    },
  );

  it_(
    'adds VAT to a standalone online-payment invoice at the standard rate',
    async () => {
      const clinic = await mkClinic();
      await enable(clinic);
      const paymentId = await insert(
        `INSERT INTO payments ("tenantId","branchId","customerId",amount,currency,status,gateway,purpose,settlement_mode,paid_at)
       VALUES ($1,$2,$3,230,'SAR','PAID','tap','BOOKING','NONE',now())`,
        [clinic.tenantId, clinic.branchId, clinic.citizen],
      );
      const issued = await ds.transaction((m) =>
        issueInvoiceForStandalonePayment(m, {
          tenantId: clinic.tenantId,
          paymentId,
        }),
      );
      expect(await row(issued!.invoiceId)).toMatchObject({
        taxable_amount: '200.00',
        tax_total_amount: '30.00',
        payment_status: 'PAID',
      });
    },
  );

  it_(
    'issues a hand-made invoice once when finalized twice at the same time',
    async () => {
      const clinic = await mkClinic();
      await enable(clinic);
      await setCurrency(clinic, 'SAR');
      const draft = await invoices.create(clinic.tenantId, {
        customerId: clinic.resident,
        items: [{ description: 'Report', quantity: 2, unitPrice: 57.5 }],
      });
      expect((await row(draft.id)).tax_profile_version_id).toBeNull();
      const results = await Promise.allSettled([
        invoices.finalize(clinic.tenantId, draft.id),
        invoices.finalize(clinic.tenantId, draft.id),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      expect(await row(draft.id)).toMatchObject({
        status: 'OPEN',
        total_amount: '115.00',
        tax_total_amount: '15.00',
      });
      await expect(
        invoices.addItems(clinic.tenantId, draft.id, {
          items: [{ description: 'Late', quantity: 1, unitPrice: 1 }],
        }),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    },
  );

  it_(
    'refuses to finalize a VAT invoice that is empty or not in SAR',
    async () => {
      const clinic = await mkClinic();
      await enable(clinic);
      await setCurrency(clinic, 'USD');
      const usd = await invoices.create(clinic.tenantId, {
        items: [{ description: 'Report', quantity: 1, unitPrice: 5 }],
      });
      await expect(
        invoices.finalize(clinic.tenantId, usd.id),
      ).rejects.toMatchObject({
        publicContext: { reason: 'TAX_CURRENCY' },
      });
      await setCurrency(clinic, 'SAR');
      const empty = await invoices.create(clinic.tenantId, {});
      await expect(
        invoices.finalize(clinic.tenantId, empty.id),
      ).rejects.toMatchObject({
        publicContext: { reason: 'TAX_NO_AMOUNT' },
      });
      expect((await row(empty.id)).status).toBe('DRAFT');
    },
  );

  it_(
    'keeps profile versions append-only, saves only real changes, and starts switched off',
    async () => {
      const clinic = await mkClinic();
      const first = await profiles.update(clinic.tenantId, registered, userId);
      expect(first.vatInvoicingEnabled).toBe(false);
      await profiles.update(clinic.tenantId, registered, userId);
      await profiles.update(
        clinic.tenantId,
        { ...registered, city: 'Jeddah' },
        userId,
      );
      const versions = await ds.getRepository(TenantTaxProfileVersion).find({
        where: { tenantId: clinic.tenantId },
      });
      expect(versions).toHaveLength(2);
      await expect(
        ds.query(
          `UPDATE tenant_tax_profile_versions SET city = 'x' WHERE id = $1`,
          [versions[0].id],
        ),
      ).rejects.toThrow(/never updated/);
    },
  );

  it_(
    'is refused by the database when a profile or figures cross clinics or do not add up',
    async () => {
      const a = await mkClinic();
      const b = await mkClinic();
      await enable(a);
      await enable(b);
      const id = await issueVisit(
        a,
        await mkVisit(a, a.resident, 115, [[a.standard, 115]]),
      );
      const [foreign] = await ds.query(
        `SELECT current_version_id AS id FROM tenant_tax_profiles WHERE "tenantId" = $1`,
        [b.tenantId],
      );
      await expect(
        ds.query(
          `UPDATE invoices SET tax_profile_version_id = $2 WHERE id = $1`,
          [id, foreign.id],
        ),
      ).rejects.toThrow(/FK_invoices_tax_profile_version/);
      await expect(
        ds.query(`UPDATE invoices SET total_amount = 116 WHERE id = $1`, [id]),
      ).rejects.toThrow(/CK_invoices_tax_figures/);
    },
  );
});
