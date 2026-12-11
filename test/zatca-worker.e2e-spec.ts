/**
 * Spec 021, phase 5 — the wiring: an invoice made through the API is filed by the REAL worker
 * (outbox relay → queue → processor), against the LOCAL SIMULATOR. Not Sandbox verification.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';

import {
  authHeader,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import { readPdfQrCodes } from './utils/pdf-file-qr';
import { WafeqSimulator } from './utils/wafeq-simulator';

import { StorageService } from '../src/modules/storage/storage.service';
import { ZatcaConfig } from '../src/modules/zatca/zatca.config';
import { WorkerModule } from '../src/worker.module';

const API = '/api/v1';

describe('ZATCA filing through the worker (e2e, against the Wafeq simulator)', () => {
  const sim = new WafeqSimulator();
  const stored = new Map<string, Buffer>();
  let e2e: E2eApp;
  let worker: TestingModule;

  beforeAll(async () => {
    await sim.start();
    const settings: Record<string, string> = {
      WAFEQ_ZATCA_MODE: 'simulation',
      WAFEQ_ZATCA_API_BASE: sim.baseUrl,
      WAFEQ_ZATCA_SIMULATION_API_KEY: sim.apiKey,
    };
    const config = new ZatcaConfig({
      get: (name: string) => settings[name],
    } as unknown as ConfigService);
    const storage = {
      isConfigured: () => true,
      upload: async (input: {
        tenantId: string;
        docType: string;
        buffer: Buffer;
      }) => {
        const storageKey = `${input.tenantId}/${input.docType}/${randomUUID()}`;
        stored.set(storageKey, input.buffer);
        return { storageKey };
      },
      discardOrphan: async () => undefined,
      getSignedDownloadUrl: async (key: string) => `https://files.test/${key}`,
    };
    e2e = await createE2eApp((builder) =>
      builder
        .overrideProvider(ZatcaConfig)
        .useValue(config)
        .overrideProvider(StorageService)
        .useValue(storage),
    );
    // Jobs other suites left unpublished are not this test's to work through.
    await e2e.dataSource.query(
      `UPDATE "outbox_jobs" SET "status" = 'PUBLISHED' WHERE "status" = 'PENDING'`,
    );
    // What `worker.ts` sets before it builds the module (the PDF renderer refuses otherwise).
    process.env.PROCESS_ROLE = 'worker';
    worker = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(ZatcaConfig)
      .useValue(config)
      .overrideProvider(StorageService)
      .useValue(storage)
      .compile();
    await worker.init();
  }, 180_000);

  afterAll(async () => {
    await worker?.close();
    await e2e?.app.close();
    await sim.stop();
  }, 60_000);

  /** A VAT-registered clinic on the simulation stage with an active default device. */
  async function clinic(label: string, vatSuffix: string, otp: string) {
    const owner = await createOwnerFixture(e2e, label);
    const http = () => request(e2e.app.getHttpServer());
    const post = (path: string, body: object = {}) =>
      http()
        .post(`${API}${path}`)
        .set(...authHeader(owner.token))
        .send(body);
    const sql = (query: string, params: unknown[]) =>
      e2e.dataSource.query(query, params) as Promise<any[]>;
    const vat = `3${String(Date.now()).slice(-10)}${vatSuffix}`;

    await http()
      .put(`${API}/tenant-tax-profile`)
      .set(...authHeader(owner.token))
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
      [owner.tenantId],
    );
    await sql(
      `INSERT INTO "tenant_settings" ("tenant_id", "currency") VALUES ($1, 'SAR')
       ON CONFLICT ("tenant_id") DO UPDATE SET "currency" = 'SAR'`,
      [owner.tenantId],
    );
    await post('/zatca/connected-account').expect(200);
    sim.validOtps.add(otp);
    await post('/zatca/devices/register', { otp }).expect(201);
    await sql(
      `UPDATE "zatca_connected_accounts" SET "reporting_started_at" = now() - interval '1 hour'
        WHERE "tenantId" = $1`,
      [owner.tenantId],
    );

    const sell = async () => {
      const created = await post('/invoices', {
        items: [{ description: 'Dressing', quantity: 1, unitPrice: 115 }],
      }).expect(201);
      await post(`/invoices/${created.body.id}/finalize`).expect(200);
      return created.body.id as string;
    };
    return { owner, http, sql, sell };
  }

  it('reports a finalised invoice, archives its XML and renders its PDF without being asked', async () => {
    const { owner, http, sql, sell } = await clinic(
      'zd-worker',
      '9993',
      '864201',
    );
    const invoiceId = await sell();

    const read = async () =>
      (
        await sql(`SELECT * FROM "zatca_documents" WHERE "invoice_id" = $1`, [
          invoiceId,
        ])
      )[0];
    const deadline = Date.now() + 60_000;
    let document = await read();
    while (Date.now() < deadline && !document.xml_storage_key) {
      await new Promise((r) => setTimeout(r, 500));
      document = await read();
    }
    expect(document.status).toBe('REPORTED');
    expect(stored.has(document.xml_storage_key)).toBe(true);

    // The QR's arrival asked for a rendering; the API hands it out once the worker made it.
    const download = () =>
      http()
        .get(`${API}/invoices/${invoiceId}/document`)
        .set(...authHeader(owner.token));
    let answer = await download();
    while (Date.now() < deadline && answer.status === 202) {
      await new Promise((r) => setTimeout(r, 500));
      answer = await download();
    }
    expect(answer.body.status).toBe('ready');
    const key = String(answer.body.url).replace('https://files.test/', '');
    expect(stored.get(key)?.subarray(0, 5).toString()).toBe('%PDF-');
    // What a phone scans from the printed file is exactly the QR the provider returned.
    expect(readPdfQrCodes(stored.get(key)!)).toEqual([document.qr_code_data]);

    const receipt = () =>
      http()
        .get(`${API}/invoices/${invoiceId}/receipt`)
        .set(...authHeader(owner.token));
    let slip = await receipt();
    while (Date.now() < deadline && slip.status === 202) {
      await new Promise((r) => setTimeout(r, 500));
      slip = await receipt();
    }
    expect(slip.body.status).toBe('ready');
    const roll = stored.get(
      String(slip.body.url).replace('https://files.test/', ''),
    );
    expect(roll?.toString('latin1')).toMatch(/\/MediaBox \[0 0 226\.77 \d+\]/);
    expect(readPdfQrCodes(roll!)).toEqual([document.qr_code_data]);
  }, 120_000);

  it('clears a burst from two clinics with a busy device, each document filed exactly once', async () => {
    const perClinic = 12;
    const clinics = [
      await clinic('zd-load-a', '9983', '864202'),
      await clinic('zd-load-b', '9973', '864203'),
    ];
    // Slow answers, so that a clinic's one device is busy when its next document arrives.
    sim.latencyMs = 600;
    const started = Date.now();
    const invoices = (
      await Promise.all(
        clinics.map(async ({ sell }) => {
          const ids: string[] = [];
          for (let i = 0; i < perClinic; i += 1) ids.push(await sell());
          return ids;
        }),
      )
    ).flat();

    const open = async () =>
      (await e2e.dataSource.query(
        `SELECT "id", "status", "status_reason", "attempt_count" FROM "zatca_documents"
          WHERE "invoice_id" = ANY($1::uuid[])`,
        [invoices],
      )) as Array<{ id: string; status: string; attempt_count: number }>;
    // The queue, its limiter and the minute sweep, as deployed.
    const deadline = Date.now() + 150_000;
    let documents = await open();
    while (
      Date.now() < deadline &&
      documents.some((d) => d.status !== 'REPORTED')
    ) {
      await new Promise((r) => setTimeout(r, 1000));
      documents = await open();
    }
    expect(documents.filter((d) => d.status !== 'REPORTED')).toEqual([]);
    expect(documents).toHaveLength(perClinic * 2);
    const [busy] = await e2e.dataSource.query(
      `SELECT count(*)::int AS count FROM "zatca_document_events"
        WHERE "reason" = 'DEVICE_BUSY' AND "document_id" = ANY($1::uuid[])`,
      [documents.map((d) => d.id)],
    );
    expect(busy.count).toBeGreaterThan(0);
    for (const document of documents) {
      expect(document.attempt_count).toBe(1);
      expect(
        sim.requests.filter(
          (r) =>
            r.method === 'POST' &&
            r.path === '/zatca/simplified-invoices/report/' &&
            r.body.reference === document.id,
        ),
      ).toHaveLength(1);
    }
    process.stdout.write(
      `[load] ${documents.length} documents reported in ${Math.round((Date.now() - started) / 1000)}s`,
    );
  }, 240_000);
});
