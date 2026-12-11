import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { WafeqSimulator } from '../../../../test/utils/wafeq-simulator';
import { ZatcaConfig } from '../zatca.config';
import { WafeqZatcaClient } from './wafeq-zatca.client';
import { WafeqConfigError } from './wafeq-zatca.errors';
import type {
  WafeqAccountContext,
  WafeqDocumentRequest,
} from './wafeq-zatca.types';

const SIM_KEY = 'zatca_sim_UnitTestKeyNotARealSecret';
const LIVE_KEY = 'zatca_live_UnitTestKeyNotARealSecret';
const OTP = '918273';

const zatcaConfig = (env: Record<string, unknown>) =>
  new ZatcaConfig({ get: (name: string) => env[name] } as ConfigService);

const document = (number = 'INV-2026-000001'): WafeqDocumentRequest => ({
  reference: `ref-${number}`,
  metadata: { zt_attempt: '1' },
  document: {
    document_number: number,
    currency: 'SAR',
    supply_date: '2026-12-03',
    tax_amount_type: 'I',
    supplier: {
      name: 'Test Clinic',
      identification: { type: 'CRN', value: '1010101010' },
      address: {
        building: '1234',
        street: 'Test St',
        district: 'Test',
        city: 'Riyadh',
        postal_code: '12345',
        country: 'SA',
      },
    },
    customer: { name: 'Test Patient' },
    line_items: [
      {
        description: 'Consultation',
        item: 'Consultation',
        quantity: '1',
        unit_price: '115.00',
        tax: { type: 'S', percent: '15' },
      },
    ],
  },
});

describe('ZatcaConfig', () => {
  it('refuses every environment when disabled (the default)', () => {
    const config = zatcaConfig({ WAFEQ_ZATCA_SIMULATION_API_KEY: SIM_KEY });
    expect(config.mode).toBe('disabled');
    expect(() => config.apiKeyFor('simulation')).toThrow(WafeqConfigError);
  });

  it('never gives a production key in simulation mode or outside production', () => {
    for (const env of [
      { WAFEQ_ZATCA_MODE: 'simulation', NODE_ENV: 'production' },
      { WAFEQ_ZATCA_MODE: 'simulation_and_production', NODE_ENV: 'test' },
    ]) {
      const config = zatcaConfig({
        ...env,
        WAFEQ_ZATCA_PRODUCTION_API_KEY: LIVE_KEY,
      });
      expect(() => config.apiKeyFor('production')).toThrow(
        expect.objectContaining({ code: 'ENVIRONMENT_NOT_ALLOWED' }),
      );
    }
  });

  it('rejects a key from the other environment, without naming its value', () => {
    const config = zatcaConfig({
      WAFEQ_ZATCA_MODE: 'simulation_and_production',
      NODE_ENV: 'production',
      WAFEQ_ZATCA_SIMULATION_API_KEY: LIVE_KEY,
      WAFEQ_ZATCA_PRODUCTION_API_KEY: SIM_KEY,
    });
    for (const environment of ['simulation', 'production'] as const) {
      let error: Error | undefined;
      try {
        config.apiKeyFor(environment);
      } catch (e) {
        error = e as Error;
      }
      expect(error).toMatchObject({ code: 'KEY_ENVIRONMENT_MISMATCH' });
      expect(error!.message).not.toContain('NotARealSecret');
    }
  });

  it('refuses a simulation key that Wafeq does not bind to simulation', () => {
    // An accounting `wafeq_` key would follow the X-ZATCA-Environment header alone.
    const config = zatcaConfig({
      WAFEQ_ZATCA_MODE: 'simulation',
      WAFEQ_ZATCA_SIMULATION_API_KEY: 'wafeq_AccountingKeyNotARealSecret',
    });
    let error: Error | undefined;
    try {
      config.apiKeyFor('simulation');
    } catch (e) {
      error = e as Error;
    }
    expect(error).toMatchObject({ code: 'KEY_ENVIRONMENT_MISMATCH' });
    expect(error!.message).not.toContain('NotARealSecret');
  });

  it('gives each environment its own key', () => {
    const config = zatcaConfig({
      WAFEQ_ZATCA_MODE: 'simulation_and_production',
      NODE_ENV: 'production',
      WAFEQ_ZATCA_SIMULATION_API_KEY: SIM_KEY,
      WAFEQ_ZATCA_PRODUCTION_API_KEY: LIVE_KEY,
    });
    expect(config.apiKeyFor('simulation')).toBe(SIM_KEY);
    expect(config.apiKeyFor('production')).toBe(LIVE_KEY);
    expect(config.apiBase).toBe('https://api.wafeq.com/v1');
  });
});

describe('WafeqZatcaClient against the local simulator', () => {
  let wafeq: WafeqSimulator;
  let client: WafeqZatcaClient;
  let logged: string[];
  let account: WafeqAccountContext;

  const build = (extra: Record<string, unknown> = {}) =>
    new WafeqZatcaClient(
      zatcaConfig({
        WAFEQ_ZATCA_MODE: 'simulation',
        WAFEQ_ZATCA_SIMULATION_API_KEY: SIM_KEY,
        WAFEQ_ZATCA_API_BASE: wafeq.baseUrl,
        ...extra,
      }),
    );

  beforeEach(async () => {
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((message: unknown) => {
          logged.push(String(message));
        });
    }
    wafeq = new WafeqSimulator(SIM_KEY);
    wafeq.validOtps.add(OTP);
    await wafeq.start();
    client = build();
    const created = await client.createConnectedAccount(
      { environment: 'simulation' },
      {
        name: 'Test Clinic',
        address: 'Test St',
        city: 'Riyadh',
        business_category: 'Healthcare',
        tax_registration_number: '300000000000003',
        country: 'SA',
      },
    );
    account = {
      environment: 'simulation',
      connectedAccountId: created.data!.id,
    };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await wafeq.stop();
  });

  const lastRequest = () => wafeq.requests[wafeq.requests.length - 1];
  const register = () =>
    client.registerDevice(account, { commonName: 'ZT-TEST', otp: OTP });

  it('sends the key, the environment and no clinic header on platform calls', async () => {
    // A clinic context passed by mistake must not leak its headers into a platform call.
    const clinic = { ...account, branch: 'Main' };
    await client.listConnectedAccounts(clinic, { page: 1, pageSize: 10 });
    const { headers, query } = lastRequest();
    expect(headers.authorization).toBe(`Api-Key ${SIM_KEY}`);
    expect(headers['x-zatca-environment']).toBe('simulation');
    expect(headers['x-zatca-connected-account-id']).toBeUndefined();
    expect(headers['x-zatca-branch']).toBeUndefined();
    expect(query).toEqual({ page: '1', page_size: '10' });
  });

  it('sends the connected account and branch on clinic calls', async () => {
    await client.registerDevice(
      { ...account, branch: 'Olaya' },
      { commonName: 'ZT-TEST', otp: OTP },
    );
    expect(lastRequest().headers['x-zatca-connected-account-id']).toBe(
      account.connectedAccountId,
    );
    expect(lastRequest().headers['x-zatca-branch']).toBe('Olaya');
    expect(lastRequest().body).toEqual({ common_name: 'ZT-TEST', otp: OTP });
  });

  it.each([
    ['no connected account', { connectedAccountId: '' }],
    ['an Arabic branch name', { branch: 'العليا' }],
    ['a header injection', { branch: 'a\r\nX-Evil: 1' }],
  ])('refuses a clinic call with %s, before any I/O', async (_, over) => {
    const before = wafeq.requests.length;
    await expect(
      client.reportDocument(
        { ...account, ...over },
        'simplified-invoices',
        document(),
      ),
    ).rejects.toThrow(WafeqConfigError);
    expect(wafeq.requests).toHaveLength(before);
  });

  it.each(['template', 'channels'])(
    'refuses to send "%s" to Wafeq',
    async (field) => {
      const before = wafeq.requests.length;
      await expect(
        client.reportDocument(account, 'simplified-invoices', {
          ...document(),
          [field]: {},
        } as WafeqDocumentRequest),
      ).rejects.toThrow(WafeqConfigError);
      expect(wafeq.requests).toHaveLength(before);
    },
  );

  it('does no I/O when the deployment may not use the environment', async () => {
    const before = wafeq.requests.length;
    await expect(
      client.getUsage({ environment: 'production' }),
    ).rejects.toThrow(WafeqConfigError);
    expect(wafeq.requests).toHaveLength(before);
  });

  it('scrubs an OTP that the provider echoes back, and never logs it or the key', async () => {
    const res = await client.registerDevice(account, {
      commonName: 'ZT-TEST',
      otp: '555111',
    });
    expect(res).toMatchObject({
      ok: false,
      status: 400,
      errorCode: 'invalid_otp',
      outcomeUnknown: false,
      transient: false,
    });
    expect(JSON.stringify(res)).not.toContain('555111');
    expect(res.errors[0].detail).toContain('[REDACTED]');
    const text = logged.join('\n');
    expect(text).toContain('/zatca/devices/register/');
    expect(text).not.toContain('555111');
    expect(text).not.toContain(SIM_KEY);
    expect(text).not.toContain(account.connectedAccountId);
  });

  it('reports, finds by reference and downloads the XML only', async () => {
    await register();
    const reported = await client.reportDocument(
      account,
      'simplified-invoices',
      document(),
    );
    expect(reported).toMatchObject({ ok: true, status: 201 });
    expect(reported.data!.status).toBe('REPORTED');

    const listed = await client.listDocuments(account, 'simplified-invoices', {
      keyword: 'reference:ref-INV-2026-000001',
    });
    expect(listed.data!.count).toBe(1);

    const xml = await client.downloadDocumentXml(
      account,
      'simplified-invoices',
      reported.data!.document.id,
    );
    expect(xml.data).toContain('<SimulatedInvoice');
    const [download, storage] = wafeq.requests.slice(-2);
    expect(download.query).toEqual({ type: 'xml' });
    // Wafeq answers with a 302 to a signed storage URL: followed once, with none of our headers.
    expect(storage.path).toMatch(/^\/storage\//);
    expect(storage.headers.authorization).toBeUndefined();
    expect(storage.headers['x-zatca-environment']).toBeUndefined();
    expect(storage.headers['x-zatca-connected-account-id']).toBeUndefined();
  });

  it.each([
    ['another host', 'https://evil.example/storage/x'],
    ['plain http to a storage host', 'http://storage.googleapis.com/b/x'],
    ['credentials in the URL', 'https://u:p@storage.googleapis.com/b/x'],
    ['no Location', undefined],
  ])('refuses a download redirect to %s', async (_, location) => {
    await register();
    const reported = await client.reportDocument(
      account,
      'simplified-invoices',
      document(),
    );
    wafeq.fail({
      match: /GET .*download/,
      when: 'before',
      status: 302,
      rawBody: '',
      headers: location ? { location } : {},
    });
    const before = wafeq.requests.length;
    const xml = await client.downloadDocumentXml(
      account,
      'simplified-invoices',
      reported.data!.document.id,
    );
    expect(xml).toMatchObject({
      ok: false,
      status: 302,
      errorCode: 'REDIRECT_REFUSED',
      outcomeUnknown: false,
    });
    expect(wafeq.requests).toHaveLength(before + 1);
  });

  it.each([
    ['FAILED', 400, false],
    ['ERROR', 424, true],
  ] as const)(
    'keeps the saved document of a %s report (HTTP %i)',
    async (outcome, status, transient) => {
      await register();
      wafeq.nextOutcome.set('INV-2026-000001', outcome);
      const res = await client.reportDocument(
        account,
        'simplified-invoices',
        document(),
      );
      expect(res).toMatchObject({
        ok: false,
        status,
        transient,
        outcomeUnknown: false,
      });
      expect(res.data!.status).toBe(outcome);
      expect(res.data!.document.id).toBeTruthy();
    },
  );

  it('retries an ERROR document only when asked', async () => {
    await register();
    wafeq.nextOutcome.set('INV-2026-000001', 'ERROR');
    const first = await client.reportDocument(
      account,
      'simplified-invoices',
      document(),
    );
    const retried = await client.retryDocument(
      account,
      'simplified-invoices',
      first.data!.document.id,
    );
    expect(retried.data!.status).toBe('REPORTED');
  });

  it('treats a time-out after the document was filed as unknown, and never resends', async () => {
    await register();
    client = build({ WAFEQ_ZATCA_TIMEOUT_MS: 200 });
    wafeq.fail({ match: /POST .*report/, when: 'after' });
    const before = wafeq.requests.length;
    const res = await client.reportDocument(
      account,
      'simplified-invoices',
      document(),
    );
    expect(res).toMatchObject({
      status: 0,
      outcomeUnknown: true,
      transient: true,
      errorCode: 'TIMEOUT',
    });
    expect(wafeq.requests).toHaveLength(before + 1);
    expect(wafeq.documents.size).toBe(1);
  });

  it.each([
    ['a 5xx', { status: 502, rawBody: '<html>' }, true, true],
    ['an unreadable success', { status: 201, rawBody: '<html>' }, true, true],
    ['a throttle', { status: 429 }, false, true],
    ['a validation error', { status: 400 }, false, false],
  ])('classifies %s', async (_, fault, outcomeUnknown, transient) => {
    wafeq.fail({ match: /usage/, when: 'before', ...fault });
    const res = await client.getUsage({ environment: 'simulation' });
    expect(res).toMatchObject({ ok: false, outcomeUnknown, transient });
  });

  it('exposes Retry-After on a throttle', async () => {
    wafeq.fail({
      match: /usage/,
      when: 'before',
      status: 429,
      headers: { 'retry-after': '7' },
    });
    const res = await client.getUsage({ environment: 'simulation' });
    expect(res.retryAfterSeconds).toBe(7);
  });

  it('refuses to follow a redirect with the API key', async () => {
    wafeq.fail({
      match: /usage/,
      when: 'before',
      status: 302,
      headers: { location: `${wafeq.baseUrl}/zatca/usage/` },
    });
    const before = wafeq.requests.length;
    const res = await client.getUsage({ environment: 'simulation' });
    expect(res).toMatchObject({ ok: false, errorCode: 'UNREACHABLE' });
    expect(wafeq.requests).toHaveLength(before + 1);
  });

  it('has no way to ask for Wafeq’s PDF', () => {
    const methods = Object.getOwnPropertyNames(WafeqZatcaClient.prototype);
    expect(methods.filter((m) => /download|pdf/i.test(m))).toEqual([
      'downloadDocumentXml',
    ]);
  });
});
