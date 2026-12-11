/**
 * Spec 021 — the REAL Wafeq ZATCA **simulation** environment, through the real app.
 *
 * Skipped unless `ZATCA_LIVE_SIMULATION=1`. Never in CI. It creates persistent simulation records
 * (one device, one reported invoice), so it is run by hand, once, and every step stops at the first
 * surprise instead of trying again:
 *
 *  1. the configuration can only reach simulation (`zatca_sim_` key, Wafeq's own base URL);
 *  2. a clinic with the taxpayer's real profile connects, and the app ADOPTS the one existing
 *     connected account for that VAT number instead of creating another;
 *  3. with an OTP from the Fatoora simulation portal, ONE device is registered through the app's
 *     own endpoint (only the real OTP is ever sent) and read back from Wafeq;
 *  4. one 115.00 SAR invoice is filed by the real submission service, read back from Wafeq, and its
 *     QR, signed XML, UUID, hash and counter are compared with what the app stored;
 *  5. the worker renders the A4 PDF and the 80 mm receipt, and the QR printed in each is decoded
 *     from the PDF file itself and compared with ZATCA's.
 *
 * It never creates a connected account (the client's create is replaced by a throw) and never
 * registers a second device: an unclear registration is looked up, never repeated.
 *
 * Inputs (none committed, none logged):
 *  - WAFEQ_LIVE_SIM_KEY                 the simulation key, passed in by the runner
 *  - ZATCA_LIVE_ACCOUNT                 the expected connected account id
 *  - ZATCA_LIVE_PROFILE                 path to a JSON tax profile (vatNumber, legalNameAr, crNumber, address)
 *  - ZATCA_LIVE_OTP                     the OTP, set in the runner's process only (preferred);
 *                                       read once and removed from the environment at once
 *  - ZATCA_LIVE_OTP_FILE                or a file holding the OTP; read once, then deleted
 *  - ZATCA_LIVE_VAT_EFFECTIVE_FROM      YYYY-MM-DD, when the profile file has no vatEffectiveFrom
 *  - ZATCA_LIVE_BUSINESS_CATEGORY       when the profile file has no businessCategory
 *  - ZATCA_LIVE_RESUME=1                a LATER run on the same database: reuses the clinic that
 *                                       already holds the account and its ACTIVE device; registers
 *                                       nothing (no OTP is read)
 *
 * The VAT effective date decides what step 4 can prove: before it, the app must charge no VAT and
 * file nothing (that is asserted, and the run stops there); from it on, the invoice is filed.
 *  - ZATCA_LIVE_OUT                     folder for the sanitized evidence
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';

import {
  authHeader,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

import { FieldCipherRegistry } from '../src/common/crypto/field-cipher.registry';
import { StorageService } from '../src/modules/storage/storage.service';
import { ZatcaReconciliationService } from '../src/modules/zatca/submission/zatca-reconciliation.service';
import { ZatcaSubmissionService } from '../src/modules/zatca/submission/zatca-submission.service';
import { WafeqZatcaClient } from '../src/modules/zatca/wafeq/wafeq-zatca.client';
import {
  WAFEQ_DEFAULT_API_BASE,
  ZatcaConfig,
} from '../src/modules/zatca/zatca.config';
import { WorkerModule } from '../src/worker.module';
import { readPdfQrCodes } from './utils/pdf-file-qr';

const API = '/api/v1';
const live = process.env.ZATCA_LIVE_SIMULATION === '1';
const resume = process.env.ZATCA_LIVE_RESUME === '1';
const RIYADH_TODAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Riyadh',
}).format(new Date());
const SIM = { environment: 'simulation' as const };

/** ZATCA's QR: base64 of tag-length-value records. Tags 1-5 are text, 6-9 are bytes. */
export function readQr(base64: string): Record<number, string> {
  const bytes = Buffer.from(base64, 'base64');
  const out: Record<number, string> = {};
  for (let i = 0; i + 2 <= bytes.length; ) {
    const tag = bytes[i];
    const length = bytes[i + 1];
    const value = bytes.subarray(i + 2, i + 2 + length);
    out[tag] = tag <= 5 ? value.toString('utf8') : `${length} bytes`;
    i += 2 + length;
  }
  return out;
}

(live ? describe : describe.skip)('ZATCA — real Wafeq simulation', () => {
  const key = process.env.WAFEQ_LIVE_SIM_KEY ?? '';
  const accountId = process.env.ZATCA_LIVE_ACCOUNT ?? '';
  const profile: Record<string, string> = live
    ? {
        vatEffectiveFrom: process.env.ZATCA_LIVE_VAT_EFFECTIVE_FROM ?? '',
        businessCategory: process.env.ZATCA_LIVE_BUSINESS_CATEGORY ?? '',
        ...(JSON.parse(
          readFileSync(process.env.ZATCA_LIVE_PROFILE!, 'utf8'),
        ) as Record<string, string>),
      }
    : {};
  const otpFile = process.env.ZATCA_LIVE_OTP_FILE ?? '';
  const out = process.env.ZATCA_LIVE_OUT ?? '';
  const stored = new Map<string, Buffer>();
  const evidence: Array<{ step: string; result: unknown }> = [];
  const note = (step: string, result: unknown) => {
    evidence.push({ step, result });
    console.log(`• ${step}: ${JSON.stringify(result).slice(0, 600)}`);
  };

  let e2e: E2eApp;
  let client: WafeqZatcaClient;
  let owner: OwnerFixture;
  /** Set when a step could not finish: every later step then does nothing. */
  let halted: string | null = null;
  let deviceReady = false;
  let documentId: string | null = null;
  let invoiceId: string | null = null;
  let worker: TestingModule | undefined;
  let storage: Record<string, unknown>;
  let config: ZatcaConfig;

  beforeAll(async () => {
    if (!key.startsWith('zatca_sim_'))
      throw new Error('A zatca_sim_ key is required');
    if (!/^cacc_[A-Za-z0-9]+$/.test(accountId))
      throw new Error('ZATCA_LIVE_ACCOUNT is required');
    if (!/^3\d{13}3$/.test(profile.vatNumber ?? ''))
      throw new Error('The profile needs vatNumber');
    // Every field the invoice or the tax profile needs comes from the taxpayer; nothing is defaulted.
    for (const field of [
      'vatEffectiveFrom',
      'businessCategory',
      'legalNameAr',
      'crNumber',
      'buildingNumber',
      'street',
      'district',
      'city',
      'postalCode',
    ]) {
      if (!profile[field]?.trim())
        throw new Error(`The profile needs ${field}`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(profile.vatEffectiveFrom))
      throw new Error('vatEffectiveFrom must be YYYY-MM-DD');
    const settings: Record<string, string> = {
      WAFEQ_ZATCA_MODE: 'simulation',
      WAFEQ_ZATCA_SIMULATION_API_KEY: key,
      WAFEQ_ZATCA_TIMEOUT_MS: '30000',
      WAFEQ_ZATCA_REGISTER_TIMEOUT_MS: '90000',
    };
    // Only the evidence is kept; the archive itself stays in memory.
    storage = {
      isConfigured: () => true,
      upload: async (input: {
        tenantId: string;
        docType: string;
        buffer: Buffer;
      }) => {
        const ext = input.docType === 'zatca_xml' ? 'xml' : 'pdf';
        const storageKey = `${input.tenantId}/${input.docType}/${randomUUID()}.${ext}`;
        stored.set(storageKey, Buffer.from(input.buffer));
        return { storageKey };
      },
      discardOrphan: async () => undefined,
      getSignedDownloadUrl: async (k: string) => `https://files.test/${k}`,
    };
    config = new ZatcaConfig({
      get: (name: string) => settings[name],
    } as unknown as ConfigService);
    if (config.apiBase !== WAFEQ_DEFAULT_API_BASE) throw new Error('Not Wafeq');
    expect(() => config.apiKeyFor('production')).toThrow();
    e2e = await createE2eApp((builder) =>
      builder
        .overrideProvider(ZatcaConfig)
        .useValue(config)
        .overrideProvider(StorageService)
        .useValue(storage),
    );
    client = e2e.app.get(WafeqZatcaClient, { strict: false });
    // This run adopts the one existing account; it must never create another.
    jest.spyOn(client, 'createConnectedAccount').mockImplementation(() => {
      throw new Error('Creating a connected account is not allowed here');
    });
    FieldCipherRegistry.set({
      encrypt: (v) =>
        v == null ? v : `sealed:${Buffer.from(v).toString('base64')}`,
      decrypt: (v) =>
        v?.startsWith('sealed:')
          ? Buffer.from(v.slice(7), 'base64').toString()
          : v,
    });
  }, 180_000);

  afterAll(async () => {
    if (out) {
      mkdirSync(out, { recursive: true });
      const file = join(out, `live-${Date.now()}.json`);
      const text = JSON.stringify(
        { environment: 'simulation', at: new Date(), halted, evidence },
        null,
        2,
      );
      if (/zatca_(sim|live)_|Api-Key/.test(text))
        throw new Error('Evidence holds a secret');
      writeFileSync(file, text);
      for (const [k, file] of stored) {
        writeFileSync(join(out, `${k.split('/').pop()}`), file);
      }
      console.log(`Evidence: ${file}`);
    }
    FieldCipherRegistry.clear();
    await worker?.close();
    await e2e?.app.close();
  });

  const http = () => request(e2e.app.getHttpServer());
  const sql = <T = any>(q: string, p: unknown[] = []) =>
    e2e.dataSource.query(q, p) as Promise<T[]>;
  const halt = (why: string) => {
    halted = why;
    note('HALT', why);
  };
  const brief = (r: {
    status: number;
    ok: boolean;
    errorCode?: string;
    errors: unknown[];
    data: unknown;
  }) => ({
    status: r.status,
    ok: r.ok,
    errorCode: r.errorCode,
    errors: r.errors,
    data: r.data,
  });

  it('connects the clinic by adopting the one existing account for its VAT number', async () => {
    const before = await client.listConnectedAccounts(SIM, { pageSize: 50 });
    const holders = (before.data?.results ?? []).filter(
      (a) => a.tax_registration_number === profile.vatNumber,
    );
    note(
      'accounts for this VAT before connecting',
      holders.map((a) => a.id),
    );
    if (!before.ok || holders.length !== 1 || holders[0].id !== accountId) {
      return halt('The provider does not hold exactly the expected account');
    }
    const theAccount = await client.getConnectedAccount(SIM, accountId);
    note('the account, read back', brief(theAccount));
    if (theAccount.data?.tax_registration_number !== profile.vatNumber) {
      return halt('The account does not hold the expected VAT number');
    }

    if (resume) {
      // The clinic of the earlier run: exactly one holds this account, with its own owner.
      const holdersHere = await sql(
        `SELECT "tenantId" FROM "zatca_connected_accounts"
          WHERE "wafeq_account_id" = $1 AND "environment" = 'simulation' AND "status" = 'ACTIVE'`,
        [accountId],
      );
      if (holdersHere.length !== 1)
        return halt('RESUME: no single clinic holds the account here');
      const tenantId: string = holdersHere[0].tenantId;
      const [user] = await sql(
        `SELECT "id", "email" FROM "users" WHERE "tenantId" = $1 ORDER BY "created_at" LIMIT 1`,
        [tenantId],
      );
      if (!user) return halt('RESUME: the clinic has no owner');
      const token = await e2e.jwt.signAsync(
        { sub: user.id, tenantId, type: 'access' },
        {
          secret: e2e.config.get<string>('JWT_ACCESS_SECRET'),
          expiresIn: '15m',
        },
      );
      owner = { tenantId, userId: user.id, token, email: user.email };
      // The profile may carry a newly confirmed effective date: a new version, same VAT number.
      await http()
        .put(`${API}/tenant-tax-profile`)
        .set(...authHeader(owner.token))
        .send({ vatRegistered: true, ...profile })
        .expect(200);
      note('RESUME: clinic reused', { tenantId });
      return;
    }

    const fixture = await createOwnerFixture(e2e, 'zatca-live');
    // The taxpayer is Inovra itself: no clinic name may appear beside its VAT number.
    await sql(`UPDATE "tenants" SET "name" = $2 WHERE "id" = $1`, [
      fixture.tenantId,
      profile.legalNameEn || profile.legalNameAr,
    ]);
    await http()
      .put(`${API}/tenant-tax-profile`)
      .set(...authHeader(fixture.token))
      .send({ vatRegistered: true, ...profile })
      .expect(200);
    await sql(
      `UPDATE "tenant_tax_profiles" SET "vat_invoicing_enabled" = true, "zatca_stage" = 'SIMULATION'
        WHERE "tenantId" = $1`,
      [fixture.tenantId],
    );
    await sql(
      `INSERT INTO "tenant_settings" ("tenant_id", "currency") VALUES ($1, 'SAR')
       ON CONFLICT ("tenant_id") DO UPDATE SET "currency" = 'SAR'`,
      [fixture.tenantId],
    );
    owner = fixture;

    const connected = await http()
      .post(`${API}/zatca/connected-account`)
      .set(...authHeader(owner.token));
    note('POST /zatca/connected-account', {
      status: connected.status,
      body: connected.body,
    });
    const [row] = await sql(
      `SELECT "status", "wafeq_account_id", "environment" FROM "zatca_connected_accounts" WHERE "tenantId" = $1`,
      [owner.tenantId],
    );
    note('stored account', row);
    const after = await client.listConnectedAccounts(SIM, { pageSize: 50 });
    note('accounts at the provider afterwards', after.data?.count);
    // Every later step (the OTP above all) depends on this one: stop here unless it fully worked.
    if (
      connected.status !== 200 ||
      row?.wafeq_account_id !== accountId ||
      row?.environment !== 'simulation' ||
      after.data?.count !== before.data?.count
    ) {
      halt('The clinic did not adopt the expected account');
    }
    expect(connected.status).toBe(200);
    expect(row).toMatchObject({
      wafeq_account_id: accountId,
      environment: 'simulation',
    });
    expect(after.data?.count).toBe(before.data?.count);
  }, 120_000);

  it('registers ONE device through the app with the real OTP, and reads it back', async () => {
    if (halted) return;
    const context = { ...SIM, connectedAccountId: accountId };
    const existing = await client.listDevices(context, { pageSize: 50 });
    note('devices before', brief(existing));
    if (!existing.ok) return halt('Could not list devices');
    if (resume) {
      // Never a registration here: the device of the earlier run, as stored and as Wafeq holds it.
      const mine = await sql(
        `SELECT "wafeq_device_id" FROM "zatca_devices" WHERE "tenantId" = $1 AND "status" = 'ACTIVE'`,
        [owner.tenantId],
      );
      const theirs = (existing.data?.results ?? []).filter(
        (d) => d.status !== 'revoked',
      );
      note('RESUME: device', { stored: mine, atProvider: theirs });
      if (
        mine.length !== 1 ||
        theirs.length !== 1 ||
        theirs[0].id !== mine[0].wafeq_device_id ||
        theirs[0].status !== 'active' ||
        theirs[0].connected_account !== accountId
      ) {
        return halt('RESUME: the stored device and the provider disagree');
      }
      deviceReady = true;
      return;
    }
    if ((existing.data?.results ?? []).some((d) => d.status !== 'revoked')) {
      return halt(
        'The account already has a device: registering another is not this run’s call',
      );
    }
    let otp = process.env.ZATCA_LIVE_OTP?.trim() ?? '';
    delete process.env.ZATCA_LIVE_OTP; // single use, whatever happens next
    if (!otp && otpFile && existsSync(otpFile)) {
      otp = readFileSync(otpFile, 'utf8').trim();
      rmSync(otpFile);
    }
    if (!otp) return halt('AWAITING_OTP');
    if (!/^\d{6}$/.test(otp)) return halt('The OTP is not 6 digits');

    const registered = await http()
      .post(`${API}/zatca/devices/register`)
      .set(...authHeader(owner.token))
      .send({ otp });
    const body = JSON.stringify(registered.body ?? {});
    if (body.includes(otp)) throw new Error('The OTP came back in the answer');
    note('POST /zatca/devices/register', {
      status: registered.status,
      body: registered.body,
    });
    const [device] = await sql(
      `SELECT "id", "status", "common_name", "wafeq_device_id", "failure_code" FROM "zatca_devices" WHERE "tenantId" = $1`,
      [owner.tenantId],
    );
    note('stored device', device);
    if (registered.status !== 201 || device?.status !== 'ACTIVE') {
      // Read-only look at what the provider holds; never a second registration.
      note(
        'devices after an unclear registration',
        brief(await client.listDevices(context, { pageSize: 50 })),
      );
      return halt(
        'Registration did not finish ACTIVE: look it up before anything else',
      );
    }
    const listed = await client.listDevices(context, { pageSize: 50 });
    note('devices of the account after registration', brief(listed));
    const live = (listed.data?.results ?? []).filter(
      (d) => d.status !== 'revoked',
    );
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      id: device.wafeq_device_id,
      connected_account: accountId,
      status: 'active',
    });
    const theirs = await client.getDevice(context, device.wafeq_device_id);
    note('device at the provider', brief(theirs));
    expect(theirs.data).toMatchObject({
      id: device.wafeq_device_id,
      common_name: device.common_name,
      status: 'active',
      connected_account: accountId,
    });
    await sql(
      `UPDATE "zatca_connected_accounts" SET "reporting_started_at" = now() - interval '1 hour'
        WHERE "tenantId" = $1`,
      [owner.tenantId],
    );
    deviceReady = true;
  }, 180_000);

  it('files one 115.00 SAR invoice and reads back what ZATCA accepted', async () => {
    if (halted || !deviceReady) return;
    const created = await http()
      .post(`${API}/invoices`)
      .set(...authHeader(owner.token))
      .send({
        items: [{ description: 'Consultation', quantity: 1, unitPrice: 115 }],
      })
      .expect(201);
    invoiceId = created.body.id as string;
    await http()
      .post(`${API}/invoices/${invoiceId}/finalize`)
      .set(...authHeader(owner.token))
      .expect(200);
    if (profile.vatEffectiveFrom > RIYADH_TODAY) {
      // Before the registration takes effect: no VAT on the invoice and nothing to report.
      const [issued] = await sql(
        `SELECT "tax_total_amount", "total_amount" FROM "invoices" WHERE "id" = $1`,
        [invoiceId],
      );
      const filed = await sql(
        `SELECT "id" FROM "zatca_documents" WHERE "invoice_id" = $1`,
        [invoiceId],
      );
      note('VAT not yet effective', {
        vatEffectiveFrom: profile.vatEffectiveFrom,
        today: RIYADH_TODAY,
        invoice: issued,
        zatcaDocuments: filed.length,
      });
      expect(Number(issued.tax_total_amount ?? 0)).toBe(0);
      expect(filed).toHaveLength(0);
      invoiceId = null;
      return halt(
        'VAT_NOT_YET_EFFECTIVE: rerun with ZATCA_LIVE_RESUME=1 from that date',
      );
    }
    const [document] = await sql(
      `SELECT * FROM "zatca_documents" WHERE "invoice_id" = $1 AND "source_type" = 'INVOICE'`,
      [invoiceId],
    );
    documentId = document.id;
    note('obligation', {
      id: document.id,
      number: document.document_number,
      status: document.status,
      taxable_minor: document.taxable_minor,
      tax_minor: document.tax_minor,
      gross_minor: document.gross_minor,
    });

    const submission = e2e.app.get(ZatcaSubmissionService, { strict: false });
    const outcome = await submission.process(owner.tenantId, document.id);
    const [done] = await sql(
      `SELECT * FROM "zatca_documents" WHERE "id" = $1`,
      [document.id],
    );
    note('submission outcome', {
      outcome,
      status: done.status,
      reason: done.status_reason,
      wafeq_document_id: done.wafeq_document_id,
      reported_ts: done.reported_ts,
      validation: done.validation ?? null,
    });
    if (done.status !== 'REPORTED')
      return halt(`Not reported: ${done.status} ${done.status_reason}`);

    const context = { ...SIM, connectedAccountId: accountId };
    const theirs = await client.getDocument(
      context,
      'simplified-invoices',
      done.wafeq_document_id,
    );
    note('document at the provider', {
      status: theirs.status,
      data: {
        ...(theirs.data as object),
        qr_code_data: theirs.data?.qr_code_data ? '(present)' : null,
      },
    });
    expect(theirs.data?.status).toBe('REPORTED');
    expect(theirs.data?.reference).toBe(document.id);
    expect(theirs.data?.qr_code_data).toBe(done.qr_code_data);

    const byReference = await client.listDocuments(
      context,
      'simplified-invoices',
      {
        keyword: `reference:${document.id}`,
      },
    );
    note('lookup by reference', {
      status: byReference.status,
      count: byReference.data?.count,
    });
    expect(byReference.data?.count).toBe(1);

    const qr = readQr(done.qr_code_data);
    note('QR fields', qr);
    expect(qr[2]).toBe(profile.vatNumber);
    expect(qr[4]).toBe('115.00');
    expect(qr[5]).toBe('15.00');
  }, 180_000);

  it('archives the signed XML and shows its identifiers inside the invoice', async () => {
    if (halted || !documentId) return;
    await e2e.app.get(ZatcaReconciliationService, { strict: false }).run();
    const [archived] = await sql(
      `SELECT * FROM "zatca_documents" WHERE "id" = $1`,
      [documentId],
    );
    const xml = stored.get(archived.xml_storage_key)?.toString('utf8');
    note('archive', {
      xml_storage_key: archived.xml_storage_key ? '(set)' : null,
      xml_sha256: archived.xml_sha256,
      xml_uuid: archived.xml_uuid,
      xml_counter: archived.xml_counter,
      xml_invoice_hash: archived.xml_invoice_hash,
      xml_previous_hash: archived.xml_previous_hash,
    });
    expect(xml).toContain(archived.document_number);

    const context = { ...SIM, connectedAccountId: accountId };
    const download = await client.downloadDocumentXml(
      context,
      'simplified-invoices',
      archived.wafeq_document_id,
    );
    const theirs = typeof download.data === 'string' ? download.data : '';
    note('XML from the provider', {
      status: download.status,
      sha256: createHash('sha256').update(theirs).digest('hex'),
    });
    expect(createHash('sha256').update(theirs).digest('hex')).toBe(
      archived.xml_sha256,
    );
    expect(theirs).toContain(archived.xml_uuid);
    expect(theirs).toContain(archived.xml_invoice_hash);

    const shown = await http()
      .get(`${API}/zatca/documents/${documentId}`)
      .set(...authHeader(owner.token))
      .expect(200);
    note('GET /zatca/documents/:id', {
      status: shown.body.status,
      identifiers: shown.body.identifiers,
      xmlArchived: shown.body.xmlArchived,
      qrCodeData: shown.body.qrCodeData ? '(present)' : null,
    });
    expect(shown.body).toMatchObject({
      status: 'REPORTED',
      xmlArchived: true,
      qrCodeData: archived.qr_code_data,
      identifiers: {
        uuid: archived.xml_uuid,
        invoiceHash: archived.xml_invoice_hash,
      },
    });
    await http()
      .get(`${API}/zatca/documents/${documentId}/xml`)
      .set(...authHeader(owner.token))
      .expect(200);
  }, 180_000);

  it("renders the PDF and the receipt, and the QR printed in each scans as ZATCA's", async () => {
    if (halted || !documentId || !invoiceId) return;
    const [document] = await sql(
      `SELECT "qr_code_data", "xml_invoice_hash" FROM "zatca_documents" WHERE "id" = $1`,
      [documentId],
    );
    const qr = readQr(document.qr_code_data);
    note('QR against the archived XML', {
      sellerName: qr[1],
      vat: qr[2],
      timestamp: qr[3],
      total: qr[4],
      tax: qr[5],
      hashMatchesXml: Buffer.from(document.qr_code_data, 'base64').includes(
        Buffer.from(document.xml_invoice_hash, 'utf8'),
      ),
    });
    expect(qr[1]).toBe(profile.legalNameAr);
    expect(qr[3]).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // What `worker.ts` does before it builds the module (the PDF renderer refuses otherwise).
    process.env.PROCESS_ROLE = 'worker';
    worker = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(ZatcaConfig)
      .useValue(config)
      .overrideProvider(StorageService)
      .useValue(storage)
      .compile();
    await worker.init();

    const deadline = Date.now() + 120_000;
    for (const format of ['document', 'receipt'] as const) {
      const ask = () =>
        http()
          .get(`${API}/invoices/${invoiceId}/${format}`)
          .set(...authHeader(owner.token));
      let answer = await ask();
      while (Date.now() < deadline && answer.status === 202) {
        await new Promise((r) => setTimeout(r, 1000));
        answer = await ask();
      }
      const key = String(answer.body.url ?? '').replace(
        'https://files.test/',
        '',
      );
      const pdf = stored.get(key);
      const scanned = pdf ? readPdfQrCodes(pdf) : [];
      note(`GET /invoices/:id/${format}`, {
        status: answer.status,
        ready: answer.body.status,
        pdf: pdf
          ? { bytes: pdf.length, head: pdf.subarray(0, 5).toString() }
          : null,
        qrScannedFromPdf: scanned.length,
        qrEqualsZatca:
          scanned.length === 1 && scanned[0] === document.qr_code_data,
      });
      expect(answer.body.status).toBe('ready');
      expect(pdf?.subarray(0, 5).toString()).toBe('%PDF-');
      expect(scanned).toEqual([document.qr_code_data]);
    }
  }, 240_000);
});
