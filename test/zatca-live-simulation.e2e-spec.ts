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
 *     QR, signed XML, UUID, hash and counter are compared with what the app stored.
 *
 * Inputs (none committed, none logged):
 *  - WAFEQ_LIVE_SIM_KEY                 the simulation key, passed in by the runner
 *  - ZATCA_LIVE_ACCOUNT                 the expected connected account id
 *  - ZATCA_LIVE_PROFILE                 path to a JSON tax profile (vatNumber, legalNameAr, crNumber, address)
 *  - ZATCA_LIVE_OTP_FILE                path to a file holding the OTP; read once, then deleted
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

const API = '/api/v1';
const live = process.env.ZATCA_LIVE_SIMULATION === '1';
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
  const profile = live
    ? (JSON.parse(
        readFileSync(process.env.ZATCA_LIVE_PROFILE!, 'utf8'),
      ) as Record<string, string>)
    : {};
  const otpFile = process.env.ZATCA_LIVE_OTP_FILE ?? '';
  const out = process.env.ZATCA_LIVE_OUT ?? '';
  const stored = new Map<string, string>();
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
    const settings: Record<string, string> = {
      WAFEQ_ZATCA_MODE: 'simulation',
      WAFEQ_ZATCA_SIMULATION_API_KEY: key,
      WAFEQ_ZATCA_TIMEOUT_MS: '30000',
      WAFEQ_ZATCA_REGISTER_TIMEOUT_MS: '90000',
    };
    // Only the evidence is kept; the archive itself stays in memory.
    const storage = {
      isConfigured: () => true,
      upload: async (input: { tenantId: string; buffer: Buffer }) => {
        const storageKey = `${input.tenantId}/zatca_xml/${randomUUID()}.xml`;
        stored.set(storageKey, input.buffer.toString('utf8'));
        return { storageKey };
      },
      discardOrphan: async () => undefined,
      getSignedDownloadUrl: async (k: string) => `https://files.test/${k}`,
    };
    const config = new ZatcaConfig({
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
      for (const [k, xml] of stored) {
        writeFileSync(join(out, `${k.split('/').pop()}`), xml);
      }
      console.log(`Evidence: ${file}`);
    }
    FieldCipherRegistry.clear();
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

    const fixture = await createOwnerFixture(e2e, 'zatca-live');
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
    if ((existing.data?.results ?? []).some((d) => d.status !== 'revoked')) {
      return halt(
        'The account already has a device: registering another is not this run’s call',
      );
    }
    if (!otpFile || !existsSync(otpFile)) return halt('AWAITING_OTP');
    const otp = readFileSync(otpFile, 'utf8').trim();
    rmSync(otpFile); // single use, whatever happens next
    if (!/^\d{6}$/.test(otp))
      return halt('The OTP file does not hold 6 digits');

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
      return halt(
        'Registration did not finish ACTIVE: look it up before anything else',
      );
    }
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
    const invoiceId: string = created.body.id;
    await http()
      .post(`${API}/invoices/${invoiceId}/finalize`)
      .set(...authHeader(owner.token))
      .expect(200);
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
    const xml = stored.get(archived.xml_storage_key);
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
});
