/**
 * Spec 021, phase 5 — obligations and the filing of simplified invoices.
 *
 * Real app, database and HTTP stack; Wafeq is the LOCAL SIMULATOR and S3 a stand-in. Nothing here
 * is Sandbox verification: the simulator's answers, rounding and duplicate rule are our guesses.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { ConfigService } from '@nestjs/config';

import {
  authHeader,
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { WafeqSimulator } from './utils/wafeq-simulator';

import { User } from '../src/entities/Auth&RBAC/User';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { InvoiceSource } from '../src/entities/enums';
import { FieldCipherRegistry } from '../src/common/crypto/field-cipher.registry';
import { issueInvoiceForAppointment } from '../src/modules/payments/invoice-collection';
import { InvoiceDocumentService } from '../src/modules/payments/invoice-document.service';
import { Payment } from '../src/entities/Payments/Payment';
import { CreditNoteDocumentService } from '../src/modules/payments/credit-note-document.service';
import { PaymentWebhookService } from '../src/modules/payments/payment-webhook.service';
import { StorageService } from '../src/modules/storage/storage.service';
import { ZatcaInvariantSweeperService } from '../src/modules/zatca/submission/zatca-invariant-sweeper.service';
import { ZatcaReconciliationService } from '../src/modules/zatca/submission/zatca-reconciliation.service';
import { ZatcaSubmissionService } from '../src/modules/zatca/submission/zatca-submission.service';
import { ZatcaConfig } from '../src/modules/zatca/zatca.config';
import { signWebhook } from '../src/modules/zatca/webhooks/webhook-signature';
import { MetricsService } from '../src/metrics/metrics.service';

const API = '/api/v1';
const TIMEOUT_MS = 1500;
const QUIET_MS = 2 * TIMEOUT_MS + 100;
const REPORT = /^POST \/zatca\/simplified-invoices\/report\/$/;

interface Clinic extends OwnerFixture {
  vat: string;
}

describe('ZATCA documents (e2e, against the Wafeq simulator)', () => {
  const sim = new WafeqSimulator();
  const stored = new Map<string, string>();
  // Throwaway signing secrets, built from readable labels so no secret-shaped literal is committed.
  const testSecret = (label: string) =>
    `whsec_${Buffer.from(label).toString('base64')}`;
  const WEBHOOK_SECRET = testSecret('simulation-webhook-secret');
  const OLD_WEBHOOK_SECRET = testSecret('previous-webhook-secret');
  const LIVE_WEBHOOK_SECRET = testSecret('live-webhook-secret-0001');
  let settings: Record<string, string>;
  let e2e: E2eApp;
  let submission: ZatcaSubmissionService;
  let vatSequence = 0;
  let slot = 0;

  beforeAll(async () => {
    await sim.start();
    settings = {
      WAFEQ_ZATCA_WEBHOOK_SECRET_SIMULATION: WEBHOOK_SECRET,
      WAFEQ_ZATCA_WEBHOOK_SECRET_SIMULATION_PREVIOUS: OLD_WEBHOOK_SECRET,
      WAFEQ_ZATCA_MODE: 'simulation',
      WAFEQ_ZATCA_API_BASE: sim.baseUrl,
      WAFEQ_ZATCA_SIMULATION_API_KEY: sim.apiKey,
      WAFEQ_ZATCA_TIMEOUT_MS: String(TIMEOUT_MS),
      WAFEQ_ZATCA_REGISTER_TIMEOUT_MS: String(TIMEOUT_MS),
    };
    const storage = {
      isConfigured: () => true,
      upload: async (input: { tenantId: string; buffer: Buffer }) => {
        const storageKey = `${input.tenantId}/zatca_xml/${randomUUID()}.xml`;
        stored.set(storageKey, input.buffer.toString('utf8'));
        return { storageKey };
      },
      discardOrphan: async () => undefined,
      getSignedDownloadUrl: async (key: string) => `https://files.test/${key}`,
    };
    e2e = await createE2eApp((builder) =>
      builder
        .overrideProvider(ZatcaConfig)
        .useValue(
          new ZatcaConfig({
            get: (name: string) => settings[name],
          } as unknown as ConfigService),
        )
        .overrideProvider(StorageService)
        .useValue(storage),
    );
    submission = e2e.app.get(ZatcaSubmissionService, { strict: false });
    // A stand-in cipher, so "encrypted at rest" is observable (this run holds no data key).
    FieldCipherRegistry.set({
      encrypt: (v) =>
        v == null ? v : `sealed:${Buffer.from(v).toString('base64')}`,
      decrypt: (v) =>
        v?.startsWith('sealed:')
          ? Buffer.from(v.slice(7), 'base64').toString()
          : v,
    });
  }, 120_000);

  afterAll(async () => {
    FieldCipherRegistry.clear();
    await e2e?.app.close();
    await sim.stop();
  });

  const http = () => request(e2e.app.getHttpServer());
  const get = (who: { token: string }, path: string) =>
    http()
      .get(`${API}${path}`)
      .set(...authHeader(who.token));
  const post = (who: { token: string }, path: string, body: object = {}) =>
    http()
      .post(`${API}${path}`)
      .set(...authHeader(who.token))
      .send(body);
  const sql = <T = any>(query: string, params: unknown[] = []) =>
    e2e.dataSource.query(query, params) as Promise<T[]>;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function connect(owner: Clinic) {
    await post(owner, '/zatca/connected-account').expect(200);
  }

  async function addDevice(owner: Clinic, branchId?: string) {
    const otp = String(100000 + (++slot % 899999));
    sim.validOtps.add(otp);
    const res = await post(owner, '/zatca/devices/register', {
      otp,
      ...(branchId ? { branchId } : {}),
    }).expect(201);
    expect(res.body.status).toBe('ACTIVE');
    // Docker's clock and this process's can differ by a moment.
    await sql(
      `UPDATE "zatca_connected_accounts" SET "reporting_started_at" = now() - interval '1 hour'
        WHERE "tenantId" = $1`,
      [owner.tenantId],
    );
    return res.body.id as string;
  }

  /** A VAT-registered clinic on the simulation stage, connected, with its default device. */
  async function clinic(
    label: string,
    options: { device?: boolean } = {},
  ): Promise<Clinic> {
    const fixture = await createOwnerFixture(e2e, label);
    const vat = `3${String(Date.now()).slice(-10)}${String(++vatSequence).padStart(3, '0')}3`;
    await http()
      .put(`${API}/tenant-tax-profile`)
      .set(...authHeader(fixture.token))
      .send({
        vatRegistered: true,
        vatNumber: vat,
        vatEffectiveFrom: '2026-01-01',
        legalNameAr: 'شركة العيادة',
        crNumber: '1010010000',
        buildingNumber: '1234',
        street: 'King Fahd Road',
        district: 'Al Olaya',
        city: 'Riyadh',
        postalCode: '12345',
        businessCategory: 'Healthcare',
      })
      .expect(200);
    await sql(
      `UPDATE "tenant_tax_profiles"
          SET "vat_invoicing_enabled" = true, "zatca_stage" = 'SIMULATION'
        WHERE "tenantId" = $1`,
      [fixture.tenantId],
    );
    await sql(
      `INSERT INTO "tenant_settings" ("tenant_id", "currency") VALUES ($1, 'SAR')
       ON CONFLICT ("tenant_id") DO UPDATE SET "currency" = 'SAR'`,
      [fixture.tenantId],
    );
    const owner = { ...fixture, vat };
    await connect(owner);
    if (options.device !== false) await addDevice(owner);
    return owner;
  }

  async function invoice(
    owner: Clinic,
    price = 115,
    options: { branchId?: string } = {},
  ) {
    const created = await post(owner, '/invoices', {
      items: [{ description: 'Dressing', quantity: 1, unitPrice: price }],
    }).expect(201);
    const id: string = created.body.id;
    if (options.branchId) {
      await sql(`UPDATE "invoices" SET "branchId" = $2 WHERE "id" = $1`, [
        id,
        options.branchId,
      ]);
    }
    await post(owner, `/invoices/${id}/finalize`).expect(200);
    return id;
  }

  const documentOf = async (invoiceId: string) =>
    (
      await sql(
        `SELECT * FROM "zatca_documents" WHERE "invoice_id" = $1 AND "source_type" = 'INVOICE'`,
        [invoiceId],
      )
    )[0];

  /** An invoice and its obligation. */
  async function owed(owner: Clinic, price = 115) {
    const id = await invoice(owner, price);
    return documentOf(id);
  }

  const run = (owner: Clinic, documentId: string) =>
    submission.process(owner.tenantId, documentId);

  const reload = async (id: string) =>
    (await sql(`SELECT * FROM "zatca_documents" WHERE "id" = $1`, [id]))[0];

  const dueNow = (id: string) =>
    sql(
      `UPDATE "zatca_documents" SET "next_attempt_at" = now() - interval '1 second' WHERE "id" = $1`,
      [id],
    );

  const history = async (id: string) =>
    (
      await sql(
        `SELECT "to_status" FROM "zatca_document_events" WHERE "document_id" = $1 ORDER BY "created_at"`,
        [id],
      )
    ).map((e) => e.to_status);

  // Invoice numbers repeat across clinics, so the shared simulator is searched by our reference.
  const atProvider = (id: string) =>
    [...sim.documents.values()].filter((d) => d.detail.reference === id);

  const reportsOf = (id: string) =>
    sim.requests.filter(
      (r) => REPORT.test(`${r.method} ${r.path}`) && r.body.reference === id,
    );

  const outbox = (documentId: string) =>
    sql(
      `SELECT "job_name", "payload" FROM "outbox_jobs" WHERE "payload"->>'documentId' = $1`,
      [documentId],
    );

  async function visit(
    owner: Clinic,
    options: { total?: number; payment?: string } = {},
  ) {
    const insert = async (query: string, params: unknown[]) =>
      (await sql(`${query} RETURNING id`, params))[0].id as string;
    const suffix = randomUUID().slice(0, 8);
    const branchId = await insert(
      `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1,$2,'Asia/Riyadh',true)`,
      [owner.tenantId, `Branch ${suffix}`],
    );
    const customerId = await insert(
      `INSERT INTO customers ("tenantId", full_name, phone) VALUES ($1,'Patient',$2)`,
      [owner.tenantId, `+9665${String(++slot).padStart(8, '0')}`],
    );
    const [existing] = await sql(
      `SELECT "id" FROM "staff_profiles" WHERE "user_id" = $1`,
      [owner.userId],
    );
    const staffId: string =
      existing?.id ??
      (await insert(
        `INSERT INTO staff_profiles ("tenantId", user_id, public_slug) VALUES ($1,$2,$3)`,
        [owner.tenantId, owner.userId, `doc-${suffix}`],
      ));
    const total = options.total ?? 115;
    const appointmentId = await insert(
      `INSERT INTO appointments ("tenantId","branchId","customerId","staffId", start_at, end_at,
                                 status, payment_status, total_amount, currency)
       VALUES ($1,$2,$3,$4, now() + $5::int * interval '1 hour',
               now() + $5::int * interval '1 hour' + interval '30 minutes',
               'COMPLETED',$6,$7,'SAR')`,
      [
        owner.tenantId,
        branchId,
        customerId,
        staffId,
        ++slot,
        options.payment ?? 'UNPAID',
        total,
      ],
    );
    return { appointmentId, branchId, customerId, total };
  }

  const issueVisit = (owner: Clinic, appointmentId: string, fail = false) =>
    e2e.dataSource.transaction(async (m) => {
      const issued = await issueInvoiceForAppointment(m, {
        tenantId: owner.tenantId,
        appointmentId,
        source: InvoiceSource.VISIT,
        actorUserId: null,
      });
      if (fail) throw new Error('rolled back');
      return issued.invoiceId;
    });

  describe('obligations', () => {
    it('are written with the invoice, and contact nobody', async () => {
      const owner = await clinic('zd-owed');
      const before = sim.requests.length;
      const document = await owed(owner);
      expect(document).toMatchObject({
        status: 'PENDING',
        document_type: 'SIMPLIFIED_INVOICE',
        environment: 'simulation',
        gross_minor: '11500',
        taxable_minor: '10000',
        tax_minor: '1500',
        payload_enc: null,
      });
      expect(await outbox(document.id)).toMatchObject([
        { job_name: 'zatca.submit' },
      ]);
      expect(sim.requests).toHaveLength(before);
    });

    it('are not owed before the first device is active', async () => {
      const owner = await clinic('zd-early', { device: false });
      expect(await documentOf(await invoice(owner))).toBeUndefined();
    });

    it('roll back with the invoice', async () => {
      const owner = await clinic('zd-rollback');
      const { appointmentId } = await visit(owner);
      await expect(issueVisit(owner, appointmentId, true)).rejects.toThrow(
        'rolled back',
      );
      expect(
        await sql(`SELECT 1 FROM "zatca_documents" WHERE "tenantId" = $1`, [
          owner.tenantId,
        ]),
      ).toHaveLength(0);
      expect(
        await sql(
          `SELECT 1 FROM "outbox_jobs" WHERE "queue" = 'zatca' AND "payload"->>'tenantId' = $1`,
          [owner.tenantId],
        ),
      ).toHaveLength(0);
    });

    it('hold an insured visit and ignore a free one', async () => {
      const owner = await clinic('zd-held');
      const insured = await visit(owner, { payment: 'INSURANCE' });
      const held = await documentOf(
        await issueVisit(owner, insured.appointmentId),
      );
      expect(held).toMatchObject({
        status: 'BLOCKED',
        status_reason: 'INSURANCE_HOLD',
        branch_id: insured.branchId,
      });
      expect(await outbox(held.id)).toHaveLength(0);

      const free = await visit(owner, { total: 0 });
      expect(
        await documentOf(await issueVisit(owner, free.appointmentId)),
      ).toMatchObject({ status: 'NOT_REQUIRED' });
    });

    it('record a credit note for a payment refunded before the invoice existed', async () => {
      const owner = await clinic('zd-early-refund');
      const v = await visit(owner);
      const [payment] = await sql(
        `INSERT INTO "payments" ("tenantId","appointmentId","customerId","branchId",amount,status,
                                 purpose,currency,paid_at,platform_fee)
         VALUES ($1,$2,$3,$4,115,'PARTIALLY_REFUNDED','BOOKING','SAR',now(),0) RETURNING id`,
        [owner.tenantId, v.appointmentId, v.customerId, v.branchId],
      );
      await sql(
        `INSERT INTO "refunds" ("tenantId","paymentId",amount,status,completed_at)
         VALUES ($1,$2,15,'SUCCEEDED',now())`,
        [owner.tenantId, payment.id],
      );
      const invoiceId = await issueVisit(owner, v.appointmentId);
      const rows = await sql(
        `SELECT * FROM "zatca_documents" WHERE "invoice_id" = $1 ORDER BY "source_type"`,
        [invoiceId],
      );
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({
        source_type: 'REFUND',
        document_type: 'SIMPLIFIED_CREDIT_NOTE',
        status: 'WAITING_DEPENDENCY',
        reference_document_number: rows[0].document_number,
        depends_on_document_id: rows[0].id,
        gross_minor: '1500',
      });
      expect(rows[1].document_number).toMatch(/^CN-\d{4}-\d{6}$/);
    });

    it('are repaired by the sweeper when one is missing', async () => {
      const owner = await clinic('zd-sweep');
      const document = await owed(owner);
      await sql(`DELETE FROM "zatca_documents" WHERE "id" = $1`, [document.id]);
      const sweeper = e2e.app.get(ZatcaInvariantSweeperService, {
        strict: false,
      });
      await sweeper.repair(0);
      expect(await documentOf(document.invoice_id)).toMatchObject({
        status: 'PENDING',
      });
    });
  });

  describe('filing', () => {
    it('reports once, stores the QR and the signed XML, and sends no template', async () => {
      const owner = await clinic('zd-report');
      const document = await owed(owner);
      await expect(run(owner, document.id)).resolves.toBe('REPORTED');
      await run(owner, document.id);

      const sent = reportsOf(document.id);
      expect(sent).toHaveLength(1);
      expect(sent[0].body).toMatchObject({
        reference: document.id,
        metadata: { zt_doc: document.id, zt_attempt: '1' },
        document: {
          tax_amount_type: 'I',
          customer: {},
          supplier: {
            name: 'شركة العيادة',
            identification: { type: 'CRN', value: '1010010000' },
          },
          line_items: [
            { quantity: '1', unit_price: '115.00', tax: { type: 'S' } },
          ],
        },
      });
      expect(Object.keys(sent[0].body.document)).not.toContain('template');
      expect(sent[0].body).not.toHaveProperty('channels');

      const done = await reload(document.id);
      expect(done.qr_code_data).toBeTruthy();
      expect(done.payload_enc).toMatch(/^sealed:/);
      expect(done.payload_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(await history(document.id)).toEqual([
        'PENDING',
        'SUBMITTING',
        'REPORTED',
      ]);

      const reconciliation = e2e.app.get(ZatcaReconciliationService, {
        strict: false,
      });
      await reconciliation.run();
      const archived = await reload(document.id);
      expect(stored.get(archived.xml_storage_key)).toContain(
        document.document_number,
      );
      // The identifiers only the signed XML carries.
      expect(archived).toMatchObject({
        xml_counter: '1',
        xml_uuid: archived.wafeq_document_id.slice(-36),
        xml_invoice_hash: expect.stringMatching(/=$/),
        xml_previous_hash: expect.stringMatching(/=$/),
      });
      const shown = await get(owner, `/zatca/documents/${document.id}`).expect(
        200,
      );
      expect(shown.body.identifiers).toEqual({
        uuid: archived.xml_uuid,
        counter: 1,
        invoiceHash: archived.xml_invoice_hash,
        previousHash: archived.xml_previous_hash,
      });
      // The QR and the archive are shown inside the one invoice.
      expect(shown.body).toMatchObject({
        qrCodeData: archived.qr_code_data,
        xmlArchived: true,
        xmlSha256: archived.xml_sha256,
        attempts: 1,
      });
      expect(shown.body).not.toHaveProperty('xmlStorageKey');
      const xml = await get(
        owner,
        `/zatca/documents/${document.id}/xml`,
      ).expect(200);
      expect(xml.body).toEqual({
        url: `https://files.test/${archived.xml_storage_key}`,
        fileName: `${document.document_number.replace(/[^A-Za-z0-9_-]/g, '_')}.xml`,
        sha256: archived.xml_sha256,
      });
      const audited = await sql(
        `SELECT count(*)::int AS n FROM "audit_logs" WHERE "action" = 'zatca.document.xml_downloaded' AND "entity_id" = $1`,
        [document.id],
      );
      expect(audited[0].n).toBe(1);
      expect(
        sim.requests.some((r) => r.query.type && r.query.type !== 'xml'),
      ).toBe(false);
    });

    it('files one report when two workers take the same document', async () => {
      const owner = await clinic('zd-race');
      const document = await owed(owner);
      await Promise.all([run(owner, document.id), run(owner, document.id)]);
      expect(reportsOf(document.id)).toHaveLength(1);
      expect((await reload(document.id)).status).toBe('REPORTED');
    });

    it('keeps one report in flight per device', async () => {
      const owner = await clinic('zd-lease');
      const first = await owed(owner);
      const second = await owed(owner);
      await sql(
        `UPDATE "zatca_documents" d SET "status" = 'SUBMITTING', "attempt_count" = 1,
                "lease_expires_at" = now() + interval '1 hour',
                "device_id" = (SELECT "id" FROM "zatca_devices" WHERE "tenantId" = d."tenantId")
          WHERE "id" = $1`,
        [first.id],
      );
      await expect(run(owner, second.id)).resolves.toBe('PENDING');
      expect((await reload(second.id)).status_reason).toBe('DEVICE_BUSY');
      expect(reportsOf(second.id)).toHaveLength(0);
    });

    it('gives the document that found the device busy a job as soon as it is free', async () => {
      const owner = await clinic('zd-next');
      const both = [await owed(owner), await owed(owner)];
      sim.latencyMs = 400;
      try {
        await Promise.all(both.map((d) => run(owner, d.id)));
      } finally {
        sim.latencyMs = 0;
      }
      const after = await Promise.all(both.map((d) => reload(d.id)));
      const filed = after.find((d) => d.status === 'REPORTED');
      const waiting = after.find((d) => d.status === 'PENDING');
      expect(waiting.status_reason).toBe('DEVICE_BUSY');
      expect(waiting.next_attempt_at.getTime()).toBeLessThanOrEqual(Date.now());
      const [woken] = await sql(
        `SELECT "job_name" FROM "outbox_jobs" WHERE "dedupe_key" = $1`,
        [`zatca-submit-${waiting.id}-after-${filed.id}`],
      );
      expect(woken).toEqual({ job_name: 'zatca.submit' });
      await expect(run(owner, waiting.id)).resolves.toBe('REPORTED');
    });

    it('keeps a local refusal and a ZATCA refusal apart, and resubmits under the same number', async () => {
      const owner = await clinic('zd-refused');
      const rejected = await owed(owner);
      sim.fail({
        match: /validate/,
        when: 'before',
        status: 400,
        body: {
          type: 'validation_error',
          errors: [
            { attr: 'document.supplier', code: 'invalid', detail: 'No.' },
          ],
        },
      });
      await expect(run(owner, rejected.id)).resolves.toBe('REJECTED');
      expect(reportsOf(rejected.id)).toHaveLength(0);

      const failed = await owed(owner);
      sim.nextOutcome.set(failed.document_number, 'FAILED');
      await expect(run(owner, failed.id)).resolves.toBe('FAILED');
      const view = await get(owner, `/zatca/documents/${failed.id}`).expect(
        200,
      );
      expect(view.body).toMatchObject({
        status: 'FAILED',
        canResubmit: true,
        errors: [{ code: 'SIMULATED', message: 'Rejected.' }],
      });
      expect(JSON.stringify(view.body)).not.toMatch(/zdoc_|zacc_|zdev_/);

      await post(owner, `/zatca/documents/${failed.id}/resubmit`).expect(200);
      await post(owner, `/zatca/documents/${failed.id}/resubmit`).expect(409);
      await expect(run(owner, failed.id)).resolves.toBe('REPORTED');
      expect(atProvider(failed.id).map((d) => d.detail.status)).toEqual([
        'FAILED',
        'REPORTED',
      ]);
    });

    it('retrieves and retries when ZATCA was unavailable', async () => {
      const owner = await clinic('zd-424');
      const document = await owed(owner);
      sim.nextOutcome.set(document.document_number, 'ERROR');
      await expect(run(owner, document.id)).resolves.toBe('ERROR');
      await dueNow(document.id);
      await expect(run(owner, document.id)).resolves.toBe('REPORTED');
      expect(reportsOf(document.id)).toHaveLength(1);
    });

    it('never resends an unanswered report: it waits, looks it up and adopts it', async () => {
      const owner = await clinic('zd-silence');
      const document = await owed(owner);
      sim.fail({ match: REPORT, when: 'after' });
      await expect(run(owner, document.id)).resolves.toBe('UNKNOWN');
      // Still inside the quiet period: nothing is asked or sent.
      const calls = sim.requests.length;
      await run(owner, document.id);
      expect(sim.requests).toHaveLength(calls);
      await wait(QUIET_MS);
      await expect(run(owner, document.id)).resolves.toBe('REPORTED');
      expect(reportsOf(document.id)).toHaveLength(1);
    });

    it('sends again only after the provider shows it never arrived', async () => {
      const owner = await clinic('zd-lost');
      const document = await owed(owner);
      sim.fail({ match: REPORT, when: 'before' });
      await expect(run(owner, document.id)).resolves.toBe('UNKNOWN');
      await wait(QUIET_MS);
      await expect(run(owner, document.id)).resolves.toBe('REPORTED');
      expect(reportsOf(document.id)).toHaveLength(2);
      expect(atProvider(document.id)).toHaveLength(1);
    });

    it('treats a taken number as a question, and a stranger holding it as a block', async () => {
      const owner = await clinic('zd-dup');
      const mine = await owed(owner);
      sim.fail({
        match: REPORT,
        when: 'after',
        status: 400,
        body: {
          type: 'validation_error',
          errors: [{ attr: 'document.document_number', code: 'duplicate' }],
        },
      });
      await expect(run(owner, mine.id)).resolves.toBe('UNKNOWN');
      await wait(QUIET_MS);
      await expect(run(owner, mine.id)).resolves.toBe('REPORTED');

      const taken = await owed(owner);
      const account = [...sim.accounts.values()].find(
        (a) => a.tax_registration_number === owner.vat,
      )!;
      const copy = structuredClone(atProvider(mine.id)[0]);
      copy.detail.reference = 'someone-else';
      copy.detail.metadata = {};
      copy.detail.document = {
        ...copy.detail.document,
        id: `zdoc_${randomUUID()}`,
        document_number: taken.document_number,
      };
      sim.documents.set(copy.detail.document.id, {
        ...copy,
        account: account.id,
      });
      await expect(run(owner, taken.id)).resolves.toBe('UNKNOWN');
      await wait(QUIET_MS);
      await expect(run(owner, taken.id)).resolves.toBe('BLOCKED');
      expect((await reload(taken.id)).status_reason).toBe('DUPLICATE_NUMBER');
    });

    it('turns an abandoned lease into a lookup', async () => {
      const owner = await clinic('zd-crash');
      const document = await owed(owner);
      await sql(
        `UPDATE "zatca_documents" d SET "status" = 'SUBMITTING', "attempt_count" = 1,
                "attempt_started_at" = now() - interval '1 hour',
                "lease_expires_at" = now() - interval '1 minute',
                "device_id" = (SELECT "id" FROM "zatca_devices" WHERE "tenantId" = d."tenantId")
          WHERE "id" = $1`,
        [document.id],
      );
      await expect(run(owner, document.id)).resolves.toBe('UNKNOWN');
      await expect(run(owner, document.id)).resolves.toBe('REPORTED');
    });

    it('stops before filing when the provider disagrees about the VAT', async () => {
      const owner = await clinic('zd-calc');
      const document = await owed(owner);
      sim.validationSkewHalalas = 1;
      try {
        await expect(run(owner, document.id)).resolves.toBe('BLOCKED');
      } finally {
        sim.validationSkewHalalas = 0;
      }
      expect((await reload(document.id)).status_reason).toBe(
        'CALCULATION_MISMATCH',
      );
      expect(reportsOf(document.id)).toHaveLength(0);
    });

    it('stops, blaming the account and not the device, when the provider no longer knows it', async () => {
      const owner = await clinic('zd-gone');
      const document = await owed(owner);
      const account = [...sim.accounts.values()].find(
        (a) => a.tax_registration_number === owner.vat,
      )!;
      sim.accounts.delete(account.id);
      try {
        await expect(run(owner, document.id)).resolves.toBe('BLOCKED');
      } finally {
        sim.accounts.set(account.id, account);
      }
      expect((await reload(document.id)).status_reason).toBe(
        'PROVIDER_NOT_FOUND',
      );
      expect(reportsOf(document.id)).toHaveLength(0);
    });

    it('refuses to file under a taxpayer that did not issue the invoice', async () => {
      const owner = await clinic('zd-trn');
      const document = await owed(owner);
      await sql(
        `UPDATE "zatca_connected_accounts" SET "vat_number" = '300000000000003' WHERE "tenantId" = $1`,
        [owner.tenantId],
      );
      const calls = sim.requests.length;
      await expect(run(owner, document.id)).resolves.toBe('BLOCKED');
      expect((await reload(document.id)).status_reason).toBe(
        'ACCOUNT_VAT_MISMATCH',
      );
      expect(sim.requests).toHaveLength(calls);
    });

    it('does not fail the invoice when the document cannot be built', async () => {
      const owner = await clinic('zd-build');
      const document = await owed(owner);
      await sql(
        `UPDATE "invoice_items"
            SET "allocated_gross_amount" = 1, "net_amount" = 1, "tax_amount" = 0
          WHERE "invoiceId" = $1`,
        [document.invoice_id],
      );
      await expect(run(owner, document.id)).resolves.toBe('BLOCKED');
      expect((await reload(document.id)).status_reason).toBe(
        'LINE_TOTAL_MISMATCH',
      );
    });

    it('waits for a device, and is released when one activates', async () => {
      const owner = await clinic('zd-waiting');
      const [device] = await get(owner, '/zatca/devices')
        .expect(200)
        .then((r) => r.body);
      await post(owner, `/zatca/devices/${device.id}/revoke`, {
        reason: 'replaced',
      }).expect(200);
      const document = await owed(owner);
      await expect(run(owner, document.id)).resolves.toBe('AWAITING_DEVICE');
      await addDevice(owner);
      expect((await reload(document.id)).status).toBe('PENDING');
      expect(await outbox(document.id)).toHaveLength(2);
      await expect(run(owner, document.id)).resolves.toBe('REPORTED');
    });

    it('uses the branch device, with its label', async () => {
      const owner = await clinic('zd-branch');
      const branch = await e2e.dataSource
        .getRepository(Branch)
        .save({ name: 'North', tenant: { id: owner.tenantId } as Tenant });
      const deviceId = await addDevice(owner, branch.id);
      const id = await invoice(owner, 115, { branchId: branch.id });
      const document = await documentOf(id);
      await run(owner, document.id);
      expect((await reload(document.id)).device_id).toBe(deviceId);
      expect(reportsOf(document.id)[0].headers['x-zatca-branch']).toBe('North');
    });

    it('cannot be pointed at another clinic’s device', async () => {
      const owner = await clinic('zd-fk-a');
      const other = await clinic('zd-fk-b');
      const document = await owed(owner);
      await expect(
        sql(
          `UPDATE "zatca_documents" SET "device_id" =
             (SELECT "id" FROM "zatca_devices" WHERE "tenantId" = $2) WHERE "id" = $1`,
          [document.id, other.tenantId],
        ),
      ).rejects.toThrow(/FK_zatca_documents_device/);
    });
  });

  describe('printing', () => {
    const documentRequest = (owner: Clinic, invoiceId: string) =>
      get(owner, `/invoices/${invoiceId}/document`);
    const renders = (invoiceId: string) =>
      sql(
        `SELECT "payload" FROM "outbox_jobs"
          WHERE "payload"->>'invoiceId' = $1 AND "dedupe_key" LIKE 'invoice-document-%'`,
        [invoiceId],
      );
    const versions = async (invoiceId: string) =>
      (
        await sql(
          `SELECT "document_version" AS version FROM "invoices" WHERE "id" = $1`,
          [invoiceId],
        )
      )[0].version as number;
    /** As if a PDF of the current version existed already. */
    const markRendered = (invoiceId: string) =>
      sql(
        `UPDATE "invoices" SET "document_key" = 'old.pdf', "document_rendered_version" = "document_version"
          WHERE "id" = $1`,
        [invoiceId],
      );

    it('is refused until the QR exists, and the QR asks for a new rendering', async () => {
      const owner = await clinic('zd-print');
      const document = await owed(owner);
      const invoiceId: string = document.invoice_id;
      // Even an up-to-date PDF without the code is not handed out.
      await markRendered(invoiceId);
      const waiting = await documentRequest(owner, invoiceId).expect(202);
      expect(waiting.body).toEqual({
        status: 'pending',
        zatca: { status: 'PENDING', reason: null },
      });

      const before = await versions(invoiceId);
      await expect(run(owner, document.id)).resolves.toBe('REPORTED');
      expect(await versions(invoiceId)).toBe(before + 1);
      expect(await renders(invoiceId)).toEqual([
        {
          payload: {
            tenantId: owner.tenantId,
            invoiceId,
            documentVersion: before + 1,
          },
        },
      ]);
      const stale = await documentRequest(owner, invoiceId).expect(202);
      expect(stale.body).toEqual({ status: 'pending' });
      await markRendered(invoiceId);
      const ready = await documentRequest(owner, invoiceId).expect(200);
      expect(ready.body.status).toBe('ready');

      const data = await e2e.app
        .get(InvoiceDocumentService, { strict: false })
        .buildDocumentData(owner.tenantId, invoiceId);
      const stored = await reload(document.id);
      expect(data.zatca).toEqual({
        printable: true,
        qrCodeData: stored.qr_code_data,
        issuedAt: new Date(stored.zatca_issue_datetime).toISOString(),
        creditNotes: [],
      });
      // Printed VAT is the frozen column, not a recalculation.
      const [figures] = await sql(
        `SELECT "tax_total_amount" AS tax, "taxable_amount" AS taxable FROM "invoices" WHERE "id" = $1`,
        [invoiceId],
      );
      expect(data.tax).toMatchObject({
        taxAmount: Number(figures.tax),
        taxableAmount: Number(figures.taxable),
      });
    });

    it('fetches a QR that a report came without', async () => {
      const owner = await clinic('zd-noqr');
      const document = await owed(owner);
      await run(owner, document.id);
      await sql(
        `UPDATE "zatca_documents" SET "qr_code_data" = NULL WHERE "id" = $1`,
        [document.id],
      );
      await documentRequest(owner, document.invoice_id).expect(202);
      const before = await versions(document.invoice_id);
      await e2e.app.get(ZatcaReconciliationService, { strict: false }).run();
      expect((await reload(document.id)).qr_code_data).toBeTruthy();
      expect(await versions(document.invoice_id)).toBe(before + 1);
    });

    it('offers an 80 mm receipt under the same rule, rendered on request', async () => {
      const owner = await clinic('zd-receipt');
      const document = await owed(owner);
      const path = `/invoices/${document.invoice_id}/receipt`;
      const waiting = await get(owner, path).expect(202);
      expect(waiting.body.zatca).toEqual({ status: 'PENDING', reason: null });

      await run(owner, document.id);
      const asked = await get(owner, path).expect(202);
      expect(asked.body).toEqual({ status: 'pending' });
      const documents = e2e.app.get(InvoiceDocumentService, { strict: false });
      const version = await versions(document.invoice_id);
      await documents.markRendered(
        owner.tenantId,
        document.invoice_id,
        version,
        'receipt.pdf',
        'receipt',
      );
      const ready = await get(owner, path).expect(200);
      expect(ready.body).toEqual({
        status: 'ready',
        url: 'https://files.test/receipt.pdf',
      });
      // The A4 document is a rendering of its own.
      await documentRequest(owner, document.invoice_id).expect(202);
      const stranger = await clinic('zd-receipt-other');
      await get(stranger, path).expect(404);
    });

    it('stays refused for a held invoice, and says why', async () => {
      const owner = await clinic('zd-printheld');
      const insured = await visit(owner, { payment: 'INSURANCE' });
      const invoiceId = await issueVisit(owner, insured.appointmentId);
      const held = await documentRequest(owner, invoiceId).expect(202);
      expect(held.body.zatca).toEqual({
        status: 'BLOCKED',
        reason: 'INSURANCE_HOLD',
      });
    });

    it('is not held back for a free invoice, which owes no report', async () => {
      const owner = await clinic('zd-printfree');
      const free = await visit(owner, { total: 0 });
      const invoiceId = await issueVisit(owner, free.appointmentId);
      const res = await documentRequest(owner, invoiceId).expect(202);
      expect(res.body).toEqual({ status: 'pending' });
    });
  });

  describe('void and revoke', () => {
    const voidInvoice = (owner: Clinic, id: string) =>
      post(owner, `/invoices/${id}/void`, { reason: 'entered twice' }).set(
        'Idempotency-Key',
        randomUUID(),
      );

    it('cancels a document that was never filed', async () => {
      const owner = await clinic('zd-void');
      const document = await owed(owner);
      await voidInvoice(owner, document.invoice_id).expect(200);
      expect(await reload(document.id)).toMatchObject({
        status: 'CANCELLED',
        status_reason: 'INVOICE_VOIDED',
      });
      await run(owner, document.id);
      expect(reportsOf(document.id)).toHaveLength(0);
    });

    it('refuses to revoke a device with a report open', async () => {
      const owner = await clinic('zd-filed');
      const document = await owed(owner);
      sim.nextOutcome.set(document.document_number, 'ERROR');
      await run(owner, document.id);
      const { device_id: deviceId } = await reload(document.id);
      const busy = await post(owner, `/zatca/devices/${deviceId}/revoke`, {
        reason: 'replaced',
      }).expect(409);
      expect(JSON.stringify(busy.body)).toContain('ZATCA_DEVICE_BUSY');
    });
  });

  describe('credit notes', () => {
    const NOTE_REPORT = /^POST \/zatca\/simplified-credit-notes\/report\/$/;
    const noteReports = (id: string) =>
      sim.requests.filter(
        (r) =>
          NOTE_REPORT.test(`${r.method} ${r.path}`) && r.body.reference === id,
      );
    const notesOf = (invoiceId: string) =>
      sql(
        `SELECT * FROM "zatca_documents"
          WHERE "invoice_id" = $1 AND "document_type" = 'SIMPLIFIED_CREDIT_NOTE'
          ORDER BY "document_number"`,
        [invoiceId],
      );
    const reconciliation = () =>
      e2e.app.get(ZatcaReconciliationService, { strict: false });

    /** A finalised two-line invoice of 115 + 230. */
    async function sale(owner: Clinic) {
      const created = await post(owner, '/invoices', {
        items: [
          { description: 'Dressing', quantity: 1, unitPrice: 115 },
          { description: 'Suture', quantity: 1, unitPrice: 230 },
        ],
      }).expect(201);
      const id: string = created.body.id;
      await post(owner, `/invoices/${id}/finalize`).expect(200);
      return documentOf(id);
    }

    async function pay(owner: Clinic, invoiceId: string, amount = '345.00') {
      await post(owner, `/invoices/${invoiceId}/payments`, {
        method: 'card',
        cardType: 'mada',
        amount,
      })
        .set('Idempotency-Key', randomUUID())
        .expect(200);
      const [payment] = await sql(
        `SELECT "id" FROM "payments" WHERE "invoiceId" = $1`,
        [invoiceId],
      );
      return payment.id as string;
    }

    /** The account the counter payment landed in; its refund must name one. */
    const receivingAccountOf = async (paymentId: string): Promise<string> =>
      (
        await sql(
          `SELECT "accountId" FROM "treasury_movements" WHERE "source_key" = $1`,
          [`payment:${paymentId}:collect`],
        )
      )[0].accountId;

    const refundAmount = async (
      owner: Clinic,
      paymentId: string,
      amount: number,
    ) =>
      post(owner, '/refunds', {
        paymentId,
        amount,
        reason: 'Patient changed plans',
        treasuryAccountId: await receivingAccountOf(paymentId),
        idempotencyKey: randomUUID(),
      }).expect(201);

    async function refundLine(owner: Clinic, invoiceId: string, index: number) {
      const paymentId = (
        await sql(`SELECT "id" FROM "payments" WHERE "invoiceId" = $1`, [
          invoiceId,
        ])
      )[0].id;
      const items = await sql(
        `SELECT "id", "total_price"::float AS price FROM "invoice_items"
          WHERE "invoiceId" = $1 ORDER BY "line_no"`,
        [invoiceId],
      );
      await post(owner, '/refunds/invoice', {
        paymentId,
        itemIds: [items[index].id],
        expectedAmount: items[index].price,
        treasuryAccountId: await receivingAccountOf(paymentId),
      })
        .set('Idempotency-Key', randomUUID())
        .expect(201);
      return items[index].id as string;
    }

    it('follow refunds, line by line, until the invoice nets to zero', async () => {
      const owner = await clinic('zc-refunds');
      const original = await sale(owner);
      const invoiceId: string = original.invoice_id;
      await run(owner, original.id);
      const paymentId = await pay(owner, invoiceId);

      const itemId = await refundLine(owner, invoiceId, 0);
      let [first] = await notesOf(invoiceId);
      expect(first).toMatchObject({
        source_type: 'REFUND',
        status: 'PENDING',
        depends_on_document_id: original.id,
        reference_document_number: original.document_number,
        gross_minor: '11500',
      });
      await expect(run(owner, first.id)).resolves.toBe('REPORTED');
      first = await reload(first.id);
      expect(first.credit_figures).toMatchObject({
        totalCents: 11500,
        taxableCents: 10000,
        taxCents: 1500,
        paymentMeansCode: '48',
        lines: [{ itemId, grossCents: 11500 }],
      });
      const [sent] = noteReports(first.id);
      expect(sent.body.document).toMatchObject({
        document_number: first.document_number,
        reference_document_number: original.document_number,
        payment_means: { code: '48' },
        tax_amount_type: 'I',
        line_items: [
          { description: 'Dressing', quantity: '1', unit_price: '115.00' },
        ],
      });
      expect(sent.body.document.payment_means.issue_reason).toBeTruthy();

      // The rest, as an amount that names no service.
      await refundAmount(owner, paymentId, 230);
      const second = (await notesOf(invoiceId))[1];
      await expect(run(owner, second.id)).resolves.toBe('REPORTED');
      const notes = await notesOf(invoiceId);
      const total = (field: string) =>
        notes.reduce((s, n) => s + Number(n[field]), 0);
      const filed = await reload(original.id);
      expect(total('gross_minor')).toBe(Number(filed.gross_minor));
      expect(total('taxable_minor')).toBe(Number(filed.taxable_minor));
      expect(total('tax_minor')).toBe(Number(filed.tax_minor));
      expect((await reload(second.id)).credit_figures.reason).toBe(
        'Patient changed plans',
      );
    });

    it('are printed once ZATCA holds them, and the invoice names them', async () => {
      const owner = await clinic('zc-print');
      const original = await sale(owner);
      const invoiceId: string = original.invoice_id;
      await run(owner, original.id);
      await pay(owner, invoiceId);
      await refundLine(owner, invoiceId, 1);
      const [note] = await notesOf(invoiceId);
      const path = `/invoices/${invoiceId}/credit-notes/${note.id}/document`;

      const waiting = await get(owner, path).expect(202);
      expect(waiting.body.zatca.status).toBe('PENDING');
      await run(owner, note.id);
      const jobs = await sql(
        `SELECT "job_name" FROM "outbox_jobs" WHERE "payload"->>'documentId' = $1
            AND "job_name" = 'analytics.creditNoteDocument'`,
        [note.id],
      );
      expect(jobs).toHaveLength(1);

      const credits = e2e.app.get(CreditNoteDocumentService, { strict: false });
      const built = (await credits.buildData(owner.tenantId, note.id))!;
      expect(built.data).toMatchObject({
        invoiceNumber: note.document_number,
        originalInvoiceNumber: original.document_number,
        total: 230,
        tax: { taxableAmount: 200, taxAmount: 30 },
        items: [{ description: 'Suture' }],
      });
      await credits.markRendered(
        owner.tenantId,
        note.id,
        built.qrCodeData,
        'cn.pdf',
      );
      const ready = await get(owner, path).expect(200);
      expect(ready.body).toEqual({
        status: 'ready',
        url: 'https://files.test/cn.pdf',
      });
      const list = await get(
        owner,
        `/invoices/${invoiceId}/credit-notes`,
      ).expect(200);
      expect(list.body.items).toEqual([
        expect.objectContaining({
          number: note.document_number,
          total: 230,
          printable: true,
        }),
      ]);
      const invoiceData = await e2e.app
        .get(InvoiceDocumentService, { strict: false })
        .buildDocumentData(owner.tenantId, invoiceId);
      expect(invoiceData.zatca?.creditNotes).toEqual([note.document_number]);

      const stranger = await clinic('zc-stranger');
      await get(stranger, path).expect(404);
      const other = await owed(owner);
      await get(
        owner,
        `/invoices/${other.invoice_id}/credit-notes/${note.id}/document`,
      ).expect(404);
    });

    it('wait for their invoice, and say so when it is stuck', async () => {
      const owner = await clinic('zc-waiting');
      const original = await sale(owner);
      sim.nextOutcome.set(original.document_number, 'FAILED');
      await run(owner, original.id);
      await pay(owner, original.invoice_id);
      await refundLine(owner, original.invoice_id, 0);
      const [note] = await notesOf(original.invoice_id);
      expect(note.status).toBe('WAITING_DEPENDENCY');
      await run(owner, note.id);
      expect(await reload(note.id)).toMatchObject({
        status: 'WAITING_DEPENDENCY',
        status_reason: 'ORIGINAL_STOPPED',
      });
      expect(noteReports(note.id)).toHaveLength(0);

      await post(owner, `/zatca/documents/${original.id}/resubmit`).expect(200);
      await expect(run(owner, original.id)).resolves.toBe('REPORTED');
      expect((await reload(note.id)).status).toBe('PENDING');
      await expect(run(owner, note.id)).resolves.toBe('REPORTED');
    });

    it('are not raised for money returned while it is still owed', async () => {
      const owner = await clinic('zc-return');
      const original = await sale(owner);
      await run(owner, original.id);
      const paymentId = await pay(owner, original.invoice_id, '100.00');
      await refundAmount(owner, paymentId, 40);
      expect(await notesOf(original.invoice_id)).toHaveLength(0);
    });

    it('are not owed for returning an overpayment', async () => {
      const owner = await clinic('zc-over');
      const original = await sale(owner);
      await run(owner, original.id);
      const paymentId = await pay(owner, original.invoice_id);
      await sql(`UPDATE "payments" SET "amount" = 445 WHERE "id" = $1`, [
        paymentId,
      ]);
      await refundAmount(owner, paymentId, 130);
      const [note] = await notesOf(original.invoice_id);
      // 100 was never part of the sale; 30 was.
      expect(note).toMatchObject({ gross_minor: '3000', status: 'PENDING' });
    });

    it('follow a refund the provider told us about', async () => {
      const owner = await clinic('zc-recon');
      const original = await sale(owner);
      await run(owner, original.id);
      const paymentId = await pay(owner, original.invoice_id);
      const webhooks = e2e.app.get(PaymentWebhookService, { strict: false });
      await e2e.dataSource.transaction(async (manager) => {
        const payment = await manager
          .getRepository(Payment)
          .findOneByOrFail({ id: paymentId });
        await (
          webhooks as unknown as {
            reconcileRefund: (...args: unknown[]) => Promise<unknown>;
          }
        ).reconcileRefund(manager, owner.tenantId, payment, {
          dedupeKey: `evt-${randomUUID()}`,
          refundedMinorUnits: 5000,
        });
      });
      const [note] = await notesOf(original.invoice_id);
      expect(note).toMatchObject({
        gross_minor: '5000',
        source_type: 'REFUND',
      });
      await expect(run(owner, note.id)).resolves.toBe('REPORTED');
      // Our own technical note is not a reason to print.
      expect((await reload(note.id)).credit_figures.reason).toContain('Refund');
      expect((await reload(note.id)).credit_figures.reason).not.toContain(
        'webhook',
      );
    });

    it('reverse the whole invoice when a filed one is voided', async () => {
      const owner = await clinic('zc-void');
      const original = await sale(owner);
      await run(owner, original.id);
      await post(owner, `/invoices/${original.invoice_id}/void`, {
        reason: 'entered twice',
      })
        .set('Idempotency-Key', randomUUID())
        .expect(200);
      expect((await reload(original.id)).status).toBe('REPORTED');
      const [note] = await notesOf(original.invoice_id);
      expect(note).toMatchObject({ source_type: 'VOID', status: 'PENDING' });
      await expect(run(owner, note.id)).resolves.toBe('REPORTED');
      expect((await reload(note.id)).credit_figures).toMatchObject({
        totalCents: 34500,
        taxCents: 4500,
        paymentMeansCode: '1',
        reason: 'entered twice',
      });
    });

    it('are dropped with a voided invoice that turns out never to have arrived', async () => {
      const owner = await clinic('zc-void-lost');
      const original = await sale(owner);
      sim.fail({ match: REPORT, when: 'before' });
      await expect(run(owner, original.id)).resolves.toBe('UNKNOWN');
      await post(owner, `/invoices/${original.invoice_id}/void`, {
        reason: 'entered twice',
      })
        .set('Idempotency-Key', randomUUID())
        .expect(200);
      const [note] = await notesOf(original.invoice_id);
      expect(note.status).toBe('WAITING_DEPENDENCY');
      await wait(QUIET_MS);
      await expect(run(owner, original.id)).resolves.toBe('CANCELLED');
      expect((await reload(note.id)).status).toBe('CANCELLED');
      expect(reportsOf(original.id)).toHaveLength(1);
    });

    it('are repaired by the sweep when one is missing', async () => {
      const owner = await clinic('zc-sweep');
      const original = await sale(owner);
      await run(owner, original.id);
      await pay(owner, original.invoice_id);
      await refundLine(owner, original.invoice_id, 0);
      await sql(
        `DELETE FROM "zatca_documents" WHERE "invoice_id" = $1 AND "source_type" = 'REFUND'`,
        [original.invoice_id],
      );
      await sql(
        `UPDATE "refunds" SET "completed_at" = now() - interval '5 minutes'
          WHERE "invoiceId" = $1`,
        [original.invoice_id],
      );
      await reconciliation().run();
      const [note] = await notesOf(original.invoice_id);
      expect(note.gross_minor).toBe('11500');
    });
  });

  describe('access', () => {
    it('is the owner’s to resubmit, the manager’s to read, and no one else’s', async () => {
      const owner = await clinic('zd-access');
      const stranger = await clinic('zd-stranger');
      const document = await owed(owner);
      sim.nextOutcome.set(document.document_number, 'FAILED');
      await run(owner, document.id);

      const staff = async (role: string) => {
        const suffix = randomUUID().slice(0, 8);
        const user = await e2e.dataSource.getRepository(User).save({
          tenant: { id: owner.tenantId } as Tenant,
          email: `${role}-${suffix}@example.test`,
          full_name: role,
          is_active: true,
        });
        await grantSystemRole(e2e, user.id, role);
        const token = await e2e.jwt.signAsync(
          { sub: user.id, tenantId: owner.tenantId, type: 'access' },
          {
            secret: e2e.config.get<string>('JWT_ACCESS_SECRET'),
            expiresIn: '15m',
          },
        );
        return { token };
      };
      const manager = await staff('manager');
      const receptionist = await staff('receptionist');

      const listed = await get(
        manager,
        '/zatca/documents?status=FAILED',
      ).expect(200);
      expect(listed.body.items.map((d: { id: string }) => d.id)).toEqual([
        document.id,
      ]);
      await post(manager, `/zatca/documents/${document.id}/resubmit`).expect(
        403,
      );
      await get(receptionist, '/zatca/documents').expect(403);
      await get(stranger, `/zatca/documents/${document.id}`).expect(404);
      await post(stranger, `/zatca/documents/${document.id}/resubmit`).expect(
        404,
      );
    });
  });

  describe('status surfaces', () => {
    it('count, filter and show where each invoice stands, within the clinic', async () => {
      const owner = await clinic('zd-surface');
      const stranger = await clinic('zd-surface-other');
      const failed = await owed(owner);
      sim.nextOutcome.set(failed.document_number, 'FAILED');
      await run(owner, failed.id);
      const waiting = await owed(owner);

      const summary = await get(owner, '/zatca/documents/summary').expect(200);
      expect(summary.body).toMatchObject({
        counts: { FAILED: 1, PENDING: 1 },
        attention: 1,
        awaitingDevice: 0,
        overdue: 0,
        alertHours: 20,
      });
      await sql(
        `UPDATE "zatca_documents" SET "created_at" = now() - interval '21 hours' WHERE "id" = $1`,
        [waiting.id],
      );
      const later = await get(owner, '/zatca/documents/summary').expect(200);
      expect(later.body.overdue).toBe(1);
      const other = await get(stranger, '/zatca/documents/summary').expect(200);
      expect(other.body).toMatchObject({ counts: {}, attention: 0 });

      const attention = await get(
        owner,
        '/zatca/documents?attention=true',
      ).expect(200);
      expect(attention.body.items.map((d: { id: string }) => d.id)).toEqual([
        failed.id,
      ]);
      const notes = await get(
        owner,
        '/zatca/documents?documentType=SIMPLIFIED_CREDIT_NOTE',
      ).expect(200);
      expect(notes.body.total).toBe(0);

      const filtered = await get(owner, '/invoices?zatcaStatus=FAILED').expect(
        200,
      );
      expect(filtered.body.data).toMatchObject([
        { id: failed.invoice_id, zatca: { status: 'FAILED' } },
      ]);
      const detail = await get(
        owner,
        `/invoices/${failed.invoice_id}/detail`,
      ).expect(200);
      expect(detail.body.zatca).toMatchObject({
        documentId: failed.id,
        status: 'FAILED',
        reportedAt: null,
      });
      await get(owner, '/invoices?zatcaStatus=nonsense').expect(400);

      // The unified list's groups: payment and e-invoice states stay independent.
      const ids = async (query: string, who: Clinic = owner) =>
        (await get(who, `/invoices?${query}`).expect(200)).body.data.map(
          (i: { id: string }) => i.id,
        );
      expect(await ids('zatcaGroup=FAILED')).toEqual([failed.invoice_id]);
      expect(await ids('zatcaGroup=NOT_SUBMITTED')).toEqual([
        waiting.invoice_id,
      ]);
      expect(await ids('zatcaGroup=REPORTED')).toEqual([]);
      expect(await ids('zatcaGroup=CLEARED')).toEqual([]);
      expect(await ids('zatcaGroup=INSURANCE_HOLD')).toEqual([]);
      expect((await ids('zatcaType=SIMPLIFIED')).sort()).toEqual(
        [failed.invoice_id, waiting.invoice_id].sort(),
      );
      expect(await ids('zatcaType=STANDARD')).toEqual([]);
      expect(await ids('zatcaGroup=FAILED', stranger)).toEqual([]);
      const row = (await get(owner, '/invoices?zatcaGroup=FAILED').expect(200))
        .body.data[0];
      expect(row.zatca).toMatchObject({
        status: 'FAILED',
        type: 'SIMPLIFIED_INVOICE',
        environment: 'simulation',
        reportedAt: null,
      });
      await get(owner, '/invoices?zatcaGroup=nonsense').expect(400);
      await get(owner, '/invoices?zatcaType=B2B').expect(400);
      // Not archived yet: no XML link.
      await get(owner, `/zatca/documents/${failed.id}/xml`).expect(404);
      await get(stranger, `/zatca/documents/${failed.id}/xml`).expect(404);
    });

    it('groups an insured invoice as an insurance hold, not a failure', async () => {
      const owner = await clinic('zd-surface-insured');
      const insured = await visit(owner, { payment: 'INSURANCE' });
      const invoiceId = await issueVisit(owner, insured.appointmentId);
      const ids = async (query: string) =>
        (await get(owner, `/invoices?${query}`).expect(200)).body.data.map(
          (i: { id: string }) => i.id,
        );
      expect(await ids('zatcaGroup=INSURANCE_HOLD')).toEqual([invoiceId]);
      expect(await ids('zatcaGroup=FAILED')).toEqual([]);
    });
  });

  describe('webhooks', () => {
    let delivery = 0;

    function deliver(
      body: object,
      options: {
        environment?: string;
        secret?: string;
        id?: string;
        ageSeconds?: number;
        tamper?: boolean;
        suffix?: string;
      } = {},
    ) {
      const raw = JSON.stringify(body);
      const id = options.id ?? `msg_${randomUUID()}_${++delivery}`;
      const timestamp = String(
        Math.floor(Date.now() / 1000) - (options.ageSeconds ?? 0),
      );
      const signature = signWebhook(
        options.secret ?? WEBHOOK_SECRET,
        id,
        timestamp,
        Buffer.from(raw),
      );
      return http()
        .post(
          `${API}/zatca/webhooks/wafeq/${options.environment ?? 'simulation'}${options.suffix ?? ''}`,
        )
        .set('Content-Type', 'application/json')
        .set('webhook-id', id)
        .set('webhook-timestamp', timestamp)
        .set('webhook-signature', `v1,${signature}`)
        .send(options.tamper ? raw.replace('}', ' }') : raw);
    }

    const events = (documentId: string) =>
      sql(
        `SELECT "outcome", "event_type" FROM "zatca_webhook_events" WHERE "document_id" = $1 ORDER BY "received_at"`,
        [documentId],
      );
    const stored_ = async () =>
      Number(
        (await sql(`SELECT count(*) AS n FROM "zatca_webhook_events"`))[0].n,
      );
    const prompts = async (documentId: string) =>
      (await outbox(documentId)).filter((j) => j.job_name === 'zatca.submit')
        .length;

    /** The body Wafeq documents (zatca.wafeq.com/reference/webhook). */
    const about = (document: { id: string; wafeq_document_id: string }) => ({
      event_id: randomUUID(),
      event_type: 'zatca.simplified_invoice.reported',
      timestamp: new Date().toISOString(),
      payload: {
        document: {
          id: document.wafeq_document_id,
          document_number: 'ignored',
          issue_datetime: new Date().toISOString(),
          supply_date: '2026-12-07',
        },
        status: 'reported',
        response: null,
      },
    });

    /** Filed, and the provider reported a temporary error: still followed. */
    async function followed(owner: Clinic) {
      const document = await owed(owner);
      sim.nextOutcome.set(document.document_number, 'ERROR');
      await run(owner, document.id);
      const filed = await reload(document.id);
      expect(filed.status).toBe('ERROR');
      return filed;
    }

    it('only prompt a look: once per delivery, never taking the status from the body', async () => {
      const owner = await clinic('zd-hook');
      const document = await followed(owner);
      const before = await prompts(document.id);
      const id = `msg_${randomUUID()}`;

      await deliver(about(document), { id }).expect(200, { received: true });
      await deliver(about(document), { id }).expect(200);

      const after = await reload(document.id);
      expect(after.status).toBe('ERROR');
      expect(after.next_attempt_at.getTime()).toBeLessThanOrEqual(
        Date.now() + 5000,
      );
      expect(await prompts(document.id)).toBe(before + 1);
      expect(await events(document.id)).toEqual([
        { outcome: 'REFRESH', event_type: 'zatca.simplified_invoice.reported' },
      ]);
    });

    it('arriving late change nothing about a reported document', async () => {
      const owner = await clinic('zd-hook-late');
      const document = await owed(owner);
      await run(owner, document.id);
      const reported = await reload(document.id);
      const before = await prompts(document.id);

      await deliver({
        ...about(reported),
        type: 'zatca.simplified_invoice.queued',
      }).expect(200);

      expect(await reload(document.id)).toEqual(reported);
      expect(await prompts(document.id)).toBe(before);
      expect(await events(document.id)).toMatchObject([{ outcome: 'IGNORED' }]);
    });

    it('accept the secret being rotated out, and a trailing slash', async () => {
      const owner = await clinic('zd-hook-rotate');
      const document = await followed(owner);
      await deliver(about(document), { secret: OLD_WEBHOOK_SECRET }).expect(
        200,
      );
      await deliver(about(document), { suffix: '/' }).expect(200);
      expect(await events(document.id)).toHaveLength(2);
    });

    it('are refused and forgotten unless signed for that environment, now', async () => {
      const owner = await clinic('zd-hook-bad');
      const document = await followed(owner);
      const before = await stored_();
      await deliver(about(document), { secret: LIVE_WEBHOOK_SECRET }).expect(
        401,
      );
      await deliver(about(document), { tamper: true }).expect(401);
      await deliver(about(document), { ageSeconds: 3600 }).expect(401);
      // No production secret on this deployment.
      await deliver(about(document), { environment: 'production' }).expect(401);
      await deliver(about(document), { environment: 'staging' }).expect(404);
      await http()
        .post(`${API}/zatca/webhooks/wafeq/simulation`)
        .send({})
        .expect(401);
      expect(await stored_()).toBe(before);
    });

    it('set aside a document nobody here knows, and never cross environments', async () => {
      const owner = await clinic('zd-hook-unknown');
      const document = await followed(owner);
      await deliver({
        event_type: 'x',
        payload: { document: { id: 'zinv_nobody' } },
      }).expect(200);
      settings.WAFEQ_ZATCA_WEBHOOK_SECRET_PRODUCTION = LIVE_WEBHOOK_SECRET;
      try {
        await deliver(about(document), {
          environment: 'production',
          secret: LIVE_WEBHOOK_SECRET,
        }).expect(200);
      } finally {
        delete settings.WAFEQ_ZATCA_WEBHOOK_SECRET_PRODUCTION;
      }
      expect(await events(document.id)).toEqual([]);
      const [last] = await sql(
        `SELECT "environment", "outcome" FROM "zatca_webhook_events" ORDER BY "received_at" DESC LIMIT 1`,
      );
      expect(last).toEqual({
        environment: 'production',
        outcome: 'UNKNOWN_DOCUMENT',
      });
    });

    it('show on the metrics, beside the documents', async () => {
      const text = await e2e.app
        .get(MetricsService, { strict: false })
        .registry.metrics();
      expect(text).toMatch(/zatca_documents\{[^}]*environment="simulation"/);
      expect(text).toMatch(
        /zatca_webhook_deliveries_total\{[^}]*outcome="rejected"/,
      );
      expect(text).toContain('zatca_oldest_unreported_age_seconds{');
    });
  });

  describe('go-live switch', () => {
    async function superAdmin() {
      const suffix = randomUUID().slice(0, 8);
      const user = await e2e.dataSource.getRepository(User).save({
        email: `zd-sa-${suffix}@example.test`,
        full_name: 'Platform admin',
        is_active: true,
      });
      await grantSystemRole(e2e, user.id, 'super_admin');
      const token = await e2e.jwt.signAsync(
        { sub: user.id, tenantId: null, type: 'access' },
        {
          secret: e2e.config.get<string>('JWT_ACCESS_SECRET'),
          expiresIn: '15m',
        },
      );
      return { token };
    }
    const path = (tenantId: string) => `/platform/zatca/tenants/${tenantId}`;
    const refusal = (res: { body: any }) =>
      res.body.error?.context?.reason ??
      res.body.context?.reason ??
      JSON.stringify(res.body);

    it('belongs to the platform alone', async () => {
      const owner = await clinic('zd-live-owner');
      await get(owner, path(owner.tenantId)).expect(403);
      await post(owner, `${path(owner.tenantId)}/stage`, {
        stage: 'OFF',
        reason: 'not mine',
      }).expect(403);
      const admin = await superAdmin();
      await get(admin, path(randomUUID())).expect(404);
    });

    it('needs a VAT profile before VAT, and VAT before e-invoicing', async () => {
      const admin = await superAdmin();
      const bare = await createOwnerFixture(e2e, 'zd-live-bare');
      const stage = `${path(bare.tenantId)}/stage`;
      const noProfile = await post(admin, stage, {
        vatInvoicing: true,
        reason: 'go live',
      }).expect(422);
      expect(refusal(noProfile)).toBe('NO_VAT_PROFILE');
      const noVat = await post(admin, stage, {
        stage: 'SIMULATION',
        reason: 'go live',
      }).expect(422);
      expect(refusal(noVat)).toBe('VAT_INVOICING_OFF');
      await post(admin, stage, { stage: 'SIMULATION' }).expect(400);
    });

    it('opens production only with every check, records who and why, and holds it while documents are open', async () => {
      const owner = await clinic('zd-live');
      const admin = await superAdmin();
      const open = await owed(owner);
      const stage = `${path(owner.tenantId)}/stage`;
      const attempt = (body: object) =>
        post(admin, stage, { reason: 'go live', ...body });
      const overview = await get(admin, path(owner.tenantId)).expect(200);
      expect(overview.body).toMatchObject({
        stage: 'SIMULATION',
        vatInvoicing: true,
        readiness: {
          taxProfileComplete: true,
          vatCertificateApproved: false,
          simulationAvailable: true,
          productionAvailable: false,
        },
        accounts: [{ environment: 'simulation', activeDevices: 1 }],
      });
      expect(JSON.stringify(overview.body)).not.toMatch(/wafeq|zatca_sim_/i);

      expect(refusal(await attempt({ stage: 'PRODUCTION' }).expect(422))).toBe(
        'PRODUCTION_NOT_AVAILABLE',
      );
      const original = { ...settings };
      Object.assign(settings, {
        NODE_ENV: 'production',
        WAFEQ_ZATCA_MODE: 'simulation_and_production',
        WAFEQ_ZATCA_PRODUCTION_API_KEY: 'zatca_live_NotARealKey',
      });
      try {
        const before = sim.requests.length;
        expect(
          refusal(await attempt({ stage: 'PRODUCTION' }).expect(422)),
        ).toBe('VAT_CERTIFICATE_NOT_APPROVED');
        await sql(
          `INSERT INTO "tenant_verification_documents" ("tenantId", "doc_type", "status")
           VALUES ($1, 'vat_certificate', 'APPROVED')`,
          [owner.tenantId],
        );
        expect(
          refusal(await attempt({ stage: 'PRODUCTION' }).expect(422)),
        ).toBe('ENTERPRISE_NOT_CONFIRMED');
        const live = await attempt({
          stage: 'PRODUCTION',
          enterpriseCapacityConfirmed: true,
        }).expect(200);
        expect(live.body.stage).toBe('PRODUCTION');
        expect(sim.requests).toHaveLength(before);

        const [audit] = await sql(
          `SELECT "old_values", "new_values", "userId" FROM "audit_logs"
            WHERE "tenantId" = $1 AND "action" = 'zatca.stage.changed'`,
          [owner.tenantId],
        );
        expect(audit.old_values).toMatchObject({ stage: 'SIMULATION' });
        expect(audit.new_values).toMatchObject({
          stage: 'PRODUCTION',
          reason: 'go live',
          enterpriseCapacityConfirmed: true,
        });

        // Where production is served, no clinic is moved to the test environment.
        expect(
          refusal(await attempt({ stage: 'SIMULATION' }).expect(422)),
        ).toBe('SIMULATION_NOT_AVAILABLE');
        expect(
          refusal(await attempt({ vatInvoicing: false }).expect(422)),
        ).toBe('VAT_INVOICING_OFF');
        await sql(
          `UPDATE "zatca_documents" SET "environment" = 'production', "status" = 'UNKNOWN' WHERE "id" = $1`,
          [open.id],
        );
        expect(refusal(await attempt({ stage: 'OFF' }).expect(422))).toBe(
          'DOCUMENTS_IN_FLIGHT',
        );
        await sql(
          `UPDATE "zatca_documents" SET "status" = 'CANCELLED' WHERE "id" = $1`,
          [open.id],
        );
        await attempt({ stage: 'OFF', vatInvoicing: false }).expect(200);
      } finally {
        for (const key of Object.keys(settings)) delete settings[key];
        Object.assign(settings, original);
      }
    });
  });
});
