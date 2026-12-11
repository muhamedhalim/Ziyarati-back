/**
 * OPERATIONAL script — answers, against Wafeq's SIMULATION environment, the questions the public
 * documentation leaves open (spec 021, plan §G Phase 1 and §I). Run it by hand; never in CI.
 *
 * SAFE BY DEFAULT: without `--run` it prints what the step would do and contacts nothing. It only
 * ever uses the simulation environment and `WAFEQ_ZATCA_SIMULATION_API_KEY`; the production key is
 * not read. With `--run`, the `account`, `device`, `documents` and `scope` steps CREATE records in
 * Wafeq simulation (connected accounts with filed documents cannot be deleted).
 *
 *   npm run zatca:sim-spike -- connection --run
 *   npm run zatca:sim-spike -- account --vat <15 digits> --run
 *   ZATCA_SPIKE_OTP=<otp> npm run zatca:sim-spike -- device --account <id> --vat <15 digits> --run
 *   npm run zatca:sim-spike -- devices --account <id> --run
 *   npm run zatca:sim-spike -- documents --account <id> --vat <15 digits> [--corpus 200] --run
 *   npm run zatca:sim-spike -- scope --account <id> --account2 <id> --vat <vat> --vat2 <vat> --run
 *
 * The OTP comes from the Fatoora SIMULATION portal, is read from the environment (not the command
 * line) and is never written to the report. Results are written to `--out` (default
 * `local/zatca-spike/`), with each downloaded XML beside them.
 *
 * Not answerable from here: whether one account id spans both environments (needs a production
 * key), whether a 424 carries a QR (cannot be forced), and whether connected-account documents
 * fire webhooks (watch the receiver while `documents` runs).
 */
import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ConfigService } from '@nestjs/config';

import { fromCents, toCents } from '../src/common/utils/money.util';
import { computeInvoiceTax } from '../src/modules/payments/invoice-tax';
import {
  WAFEQ_DEFAULT_API_BASE,
  ZatcaConfig,
} from '../src/modules/zatca/zatca.config';
import { WafeqZatcaClient } from '../src/modules/zatca/wafeq/wafeq-zatca.client';
import {
  classifyRefusal,
  classifyReport,
} from '../src/modules/zatca/submission/outcome-classifier';
import { failureCode } from '../src/modules/zatca/onboarding/zatca-refusal';
import type {
  WafeqAccountContext,
  WafeqDocumentRequest,
  WafeqLine,
  WafeqResponse,
} from '../src/modules/zatca/wafeq/wafeq-zatca.types';

const STEPS = [
  'connection',
  'probes',
  'account',
  'account-update',
  'device',
  'devices',
  'documents',
  'scope',
] as const;
type Step = (typeof STEPS)[number];

const PLAN: Record<Step, string[]> = {
  connection: ['read usage', 'list connected accounts (read-only)'],
  probes: [
    'READ-ONLY, creates nothing: list connected accounts page by page',
    'read, list and download against an account and ids that do not exist',
    'validate (never report) a document under an account that does not exist',
    'call with a deliberately invalid simulation key',
    'run every answer through our outcome classifier',
  ],
  'account-update': [
    'read the connected account and check it holds --vat',
    'PATCH only the fields given (--name, --address, --city, --country, --category, --clear-category)',
    'read it back',
  ],
  account: [
    'list connected accounts; if one already holds this VAT number, read it back and stop',
    'otherwise create ONE simulation connected account',
    'read it back',
  ],
  device: [
    'read the connected account and check it holds --vat',
    'list its devices; stop if one is already there',
    'register ONE device with ZATCA_SPIKE_OTP (no wrong-OTP probe), then find it by common_name',
  ],
  devices: ['READ-ONLY: list the account devices and read each one back'],
  documents: [
    'validate a 10.00 SAR VAT-inclusive line and a price corpus (rounding)',
    'validate a line discount (allowance semantics)',
    'report one simplified invoice with a fixed created_ts and distinct item/description',
    'look it up by reference immediately, download its XML',
    'report the same document_number again (duplicate rule)',
    'report two documents at once on the same device',
  ],
  scope: [
    'report the SAME document_number under two connected accounts (is uniqueness per account?)',
  ],
};

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const required = (name: string): string => {
  const value = flag(name);
  if (!value || value.startsWith('--'))
    throw new Error(`--${name} is required`);
  return value;
};

/** Simulation only, whatever the shell or `.env` says; the key goes nowhere but Wafeq or loopback. */
function simulationClient(keyOverride?: string): WafeqZatcaClient {
  const base = process.env.WAFEQ_ZATCA_API_BASE?.trim();
  if (
    base &&
    base !== WAFEQ_DEFAULT_API_BASE &&
    !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(base)
  ) {
    throw new Error('WAFEQ_ZATCA_API_BASE must be unset or a loopback address');
  }
  const env: Record<string, string | undefined> = {
    WAFEQ_ZATCA_MODE: 'simulation',
    WAFEQ_ZATCA_SIMULATION_API_KEY:
      keyOverride ?? process.env.WAFEQ_ZATCA_SIMULATION_API_KEY,
    WAFEQ_ZATCA_ORGANIZATION_ID: process.env.WAFEQ_ZATCA_ORGANIZATION_ID,
    WAFEQ_ZATCA_API_BASE: base,
  };
  const config = new ZatcaConfig({
    get: (name: string) => env[name],
  } as ConfigService);
  config.apiKeyFor('simulation'); // fail now if it is missing or is a live key
  return new WafeqZatcaClient(config);
}

const SIM = { environment: 'simulation' as const };
const accountContext = (connectedAccountId: string): WafeqAccountContext => ({
  ...SIM,
  connectedAccountId,
});

const findings: Array<{ probe: string; result: unknown }> = [];
function record(probe: string, result: unknown): void {
  findings.push({ probe, result });
  console.log(`• ${probe}: ${JSON.stringify(result).slice(0, 400)}`);
}

const summary = (r: WafeqResponse<unknown>) => ({
  status: r.status,
  outcomeUnknown: r.outcomeUnknown,
  errorCode: r.errorCode,
  retryAfterSeconds: r.retryAfterSeconds,
  data: r.data,
});

/** Rate limits are undocumented: stay slow, and stop the run rather than push through a 429. */
async function paced<T>(call: Promise<WafeqResponse<T>>) {
  const response = await call;
  if (response.status === 429) {
    record('throttled', summary(response));
    throw new Error('Wafeq answered 429; stopping');
  }
  await new Promise((r) => setTimeout(r, Number(flag('delay-ms') ?? 250)));
  return response;
}

function invoice(
  number: string,
  vat: string,
  lines: WafeqLine[],
  extra: Partial<WafeqDocumentRequest['document']> = {},
): WafeqDocumentRequest {
  const now = new Date().toISOString();
  return {
    reference: `spike-${number}`,
    metadata: { zt_spike: '1' },
    language: 'ar',
    document: {
      document_number: number,
      currency: 'SAR',
      supply_date: now.slice(0, 10),
      tax_amount_type: 'I',
      supplier: {
        name: 'ZiyaraTech Simulation Clinic',
        identification: { type: 'CRN', value: flag('cr') ?? '1010010000' },
        address: {
          building: '1234',
          street: 'King Fahd Road',
          district: 'Al Olaya',
          city: 'Riyadh',
          postal_code: '12345',
          country: 'SA',
        },
      },
      customer: { name: 'Simulation Patient' },
      line_items: lines,
      ...extra,
    },
  };
}

const line = (unitPrice: string, over: Partial<WafeqLine> = {}): WafeqLine => ({
  description: 'استشارة / Consultation',
  item: 'Consultation',
  quantity: '1',
  unit_price: unitPrice,
  tax: { type: 'S', percent: '15' },
  ...over,
});

const money = (cents: number) => fromCents(cents).toFixed(2);

const steps: Record<
  Step,
  (client: WafeqZatcaClient, outDir: string) => Promise<void>
> = {
  async connection(client) {
    record('usage', summary(await paced(client.getUsage(SIM))));
    record(
      'connected accounts',
      summary(await paced(client.listConnectedAccounts(SIM, { pageSize: 20 }))),
    );
  },

  /** Read-only: GETs, a validate that cannot file, and answers about things that do not exist. */
  async probes(client) {
    const shape = (r: WafeqResponse<unknown>) => ({
      status: r.status,
      ok: r.ok,
      outcomeUnknown: r.outcomeUnknown,
      transient: r.transient,
      errorCode: r.errorCode,
      errors: r.errors,
      failureCode: failureCode(r),
      refusal: classifyRefusal(r) ?? null,
    });

    const page1 = await paced(
      client.listConnectedAccounts(SIM, { pageSize: 1 }),
    );
    record('list connected accounts, page_size=1', summary(page1));
    const accounts = page1.data?.count ?? 0;
    if (accounts > 0) {
      // Something exists after all: stop, so nothing below can touch a real account.
      record(
        'stopped',
        `the simulation organisation has ${accounts} account(s)`,
      );
      return;
    }
    record(
      'list connected accounts, page beyond the end',
      shape(
        await paced(
          client.listConnectedAccounts(SIM, { page: 2, pageSize: 1 }),
        ),
      ),
    );
    record(
      'get a connected account that does not exist',
      shape(await paced(client.getConnectedAccount(SIM, randomUUID()))),
    );

    const ghost = accountContext(randomUUID());
    record(
      'list devices of an unknown account',
      shape(await paced(client.listDevices(ghost))),
    );
    record(
      'get an unknown device',
      shape(await paced(client.getDevice(ghost, randomUUID()))),
    );
    record(
      'list documents of an unknown account',
      shape(
        await paced(
          client.listDocuments(ghost, 'simplified-invoices', { pageSize: 1 }),
        ),
      ),
    );
    const missing = await paced(
      client.getDocument(ghost, 'simplified-invoices', randomUUID()),
    );
    record('get an unknown document', shape(missing));
    record(
      '…as a report outcome',
      classifyReport(missing as WafeqResponse<never>),
    );
    record(
      'download XML of an unknown document',
      shape(
        await paced(
          client.downloadDocumentXml(
            ghost,
            'simplified-invoices',
            randomUUID(),
          ),
        ),
      ),
    );
    // No VAT number is sent; the account does not exist, so nothing can be filed.
    const validation = await paced(
      client.validateDocument(
        ghost,
        'simplified-invoices',
        invoice(`PROBE-${Date.now().toString(36).toUpperCase()}`, '', [
          line('115.00'),
        ]),
      ),
    );
    record('validate under an unknown account', {
      ...shape(validation),
      data: validation.data,
    });

    // A made-up key with the right prefix: shows what a revoked or mistyped key looks like.
    const badKey = await paced(
      simulationClient(`zatca_sim_${randomUUID().replace(/-/g, '')}`).getUsage(
        SIM,
      ),
    );
    record('usage with an invalid key', shape(badKey));
    record(
      '…as a report outcome',
      classifyReport(badKey as WafeqResponse<never>),
    );
  },

  /** Changes only the given fields of ONE existing account; never its VAT number. */
  async 'account-update'(client) {
    const id = required('account');
    const vat = required('vat');
    const before = await paced(client.getConnectedAccount(SIM, id));
    record('connected account before', summary(before));
    if (!before.ok || before.data?.tax_registration_number !== vat) {
      throw new Error(
        'Account not found or not this VAT number; nothing changed',
      );
    }
    const changes: Record<string, string> = {};
    for (const field of ['name', 'address', 'city', 'country'] as const) {
      const value = flag(field);
      if (value !== undefined) changes[field] = value;
    }
    if (args.includes('--clear-category')) changes.business_category = '';
    const category = flag('category');
    if (category !== undefined) {
      if (!category.trim() || category.length > 200)
        throw new Error('--category must be 1-200 characters');
      changes.business_category = category;
    }
    if (!Object.keys(changes).length) throw new Error('Nothing to change');
    record('requested changes', changes);
    const updated = await paced(
      client.updateConnectedAccount(SIM, id, changes),
    );
    record('PATCH connected account', summary(updated));
    if (updated.outcomeUnknown) {
      record('STOP', 'outcome unknown: read the account before anything else');
    }
    record(
      'connected account after',
      summary(await paced(client.getConnectedAccount(SIM, id))),
    );
  },

  async account(client) {
    const vat = required('vat');
    if (!/^\d{15}$/.test(vat))
      throw new Error('--vat must be exactly 15 digits');

    // Creates at most one account: look first, and stop on anything but a clean "none".
    const existing: Array<{ id: string }> = [];
    for (let page = 1; ; page += 1) {
      const listed = await paced(
        client.listConnectedAccounts(SIM, { page, pageSize: 50 }),
      );
      if (!listed.ok || !Array.isArray(listed.data?.results)) {
        record('list before create', summary(listed));
        throw new Error('Could not list connected accounts; nothing created');
      }
      existing.push(
        ...listed.data.results.filter((a) => a.tax_registration_number === vat),
      );
      if (!listed.data.next) break;
      if (page >= 20)
        throw new Error('Too many accounts to check; nothing created');
    }
    record('accounts already holding this VAT number', existing.length);
    if (existing.length) {
      for (const a of existing) {
        record(
          'read existing connected account (not creating another)',
          summary(await paced(client.getConnectedAccount(SIM, a.id))),
        );
      }
      return;
    }

    const created = await paced(
      client.createConnectedAccount(SIM, {
        name: flag('name') ?? `ZiyaraTech spike ${Date.now()}`,
        address: 'King Fahd Road, Al Olaya',
        city: 'Riyadh',
        country: 'SA',
        business_category: 'Healthcare',
        tax_registration_number: vat,
      }),
    );
    record('create connected account', summary(created));
    if (created.outcomeUnknown) {
      record(
        'STOP',
        'outcome unknown: list connected accounts before anything else; do not run this again',
      );
      return;
    }
    if (created.data?.id) {
      record(
        'read connected account',
        summary(await paced(client.getConnectedAccount(SIM, created.data.id))),
      );
    }
  },

  /**
   * Registers ONE device, once. No wrong-OTP probe: only the real OTP is ever sent. Refuses when the
   * account is not the expected taxpayer or already has a device, and never retries.
   */
  async device(client) {
    const context = accountContext(required('account'));
    const vat = required('vat');
    const otp = process.env.ZATCA_SPIKE_OTP?.trim();
    if (!otp) throw new Error('Set ZATCA_SPIKE_OTP');
    if (!/^\d{6}$/.test(otp))
      throw new Error('ZATCA_SPIKE_OTP must be 6 digits');
    const commonName = flag('name') ?? `ZT-SIM-${Date.now()}`;

    const account = await paced(
      client.getConnectedAccount(SIM, context.connectedAccountId),
    );
    record('connected account', summary(account));
    if (!account.ok || account.data?.tax_registration_number !== vat) {
      throw new Error('Account not found or not this VAT number; nothing sent');
    }
    const before = await paced(client.listDevices(context, { pageSize: 50 }));
    record('devices before', summary(before));
    if (!before.ok || !Array.isArray(before.data?.results)) {
      throw new Error('Could not list devices; nothing sent');
    }
    const live = before.data.results.filter((d) => d.status !== 'revoked');
    if (live.length) {
      record(
        'STOP',
        `the account already has ${live.length} device(s); nothing sent`,
      );
      return;
    }

    const registered = await paced(
      client.registerDevice(context, { commonName, otp }),
    );
    record('register device', { commonName, ...summary(registered) });
    if (registered.outcomeUnknown) {
      record(
        'STOP',
        'outcome unknown: run the read-only "devices" step; do not run this again',
      );
    }
    record(
      'find device by common_name',
      summary(
        await paced(client.listDevices(context, { keyword: commonName })),
      ),
    );
  },

  /** Read-only: the account's devices, each read back by id. */
  async devices(client) {
    const context = accountContext(required('account'));
    const listed = await paced(client.listDevices(context, { pageSize: 50 }));
    record('devices', summary(listed));
    for (const d of listed.data?.results ?? []) {
      record(
        `device ${d.id}`,
        summary(await paced(client.getDevice(context, d.id))),
      );
    }
  },

  async documents(client, outDir) {
    const context = accountContext(required('account'));
    const vat = required('vat');
    const run = Date.now().toString(36).toUpperCase();
    const validate = (request: WafeqDocumentRequest) =>
      paced(client.validateDocument(context, 'simplified-invoices', request));
    const report = (request: WafeqDocumentRequest) =>
      paced(client.reportDocument(context, 'simplified-invoices', request));

    // 10.00 has no exact split with line rounding: 8.69 gives 9.99 and 8.70 gives 10.01.
    record(
      'rounding: 10.00 inclusive',
      summary(await validate(invoice(`SPIKE-${run}-R`, vat, [line('10.00')]))),
    );

    // Compares Wafeq's arithmetic with OUR engine, on one to four lines per invoice.
    const corpus: Array<{ matches: boolean }> = [];
    const size = Number(flag('corpus') ?? 200);
    for (let i = 1; i <= size; i += 1) {
      const prices = Array.from(
        { length: 1 + (i % 4) },
        (_, n) => i * 37 + 1 + n * 101, // halalas
      );
      const totalCents = prices.reduce((a, b) => a + b, 0);
      const ours = computeInvoiceTax({
        totalCents,
        lines: prices.map((priceCents, n) => ({
          key: String(n),
          priceCents,
          treatment: 'STANDARD',
        })),
      });
      const res = await validate(
        invoice(
          `SPIKE-${run}-C${i}`,
          vat,
          prices.map((p) => line(money(p))),
        ),
      );
      const v = res.data;
      corpus.push({
        prices: prices.map(money),
        ours: {
          taxable: money(ours.taxableCents),
          tax: money(ours.taxCents),
          payableRounding: money(ours.payableRoundingCents),
          payable: money(totalCents),
        },
        status: res.status,
        wafeq: v,
        matches:
          !!v &&
          toCents(v.calculated_total_amount_net) === ours.taxableCents &&
          toCents(v.calculated_total_amount_tax) === ours.taxCents &&
          toCents(v.calculated_payable_amount_gross) === totalCents,
      } as { matches: boolean });
    }
    writeFileSync(
      join(outDir, `corpus-${run}.json`),
      JSON.stringify(corpus, null, 2),
    );
    record('rounding corpus against our tax engine', {
      size,
      mismatches: corpus.filter((c) => !c.matches).length,
    });

    record(
      'line discount (inclusive)',
      summary(
        await validate(
          invoice(`SPIKE-${run}-D`, vat, [
            line('115.00', {
              discounts: [{ reason: '95', amount: '15.00' }],
            }),
          ]),
        ),
      ),
    );

    const number = `SPIKE-${run}-1`;
    const issuedAt = new Date(Date.now() - 3_600_000).toISOString();
    const request = invoice(
      number,
      vat,
      [
        line('115.00', {
          item: 'ITEM-FIELD',
          description: 'DESCRIPTION-FIELD',
        }),
      ],
      { created_ts: issuedAt },
    );
    const first = await report(request);
    record('report', { sentCreatedTs: issuedAt, ...summary(first) });

    // Looked up at once, to see whether the list lags behind the write.
    record(
      'lookup by reference',
      summary(
        await paced(
          client.listDocuments(context, 'simplified-invoices', {
            keyword: `reference:${request.reference}`,
          }),
        ),
      ),
    );

    const id = first.data?.document?.id;
    if (id) {
      const xml = await paced(
        client.downloadDocumentXml(context, 'simplified-invoices', id),
      );
      if (xml.ok && typeof xml.data === 'string') {
        const file = join(outDir, `${number}.xml`);
        writeFileSync(file, xml.data);
        record('signed XML (inspect issue time, item, description)', {
          file,
          sha256: createHash('sha256').update(xml.data).digest('hex'),
        });
      } else {
        record('signed XML', summary(xml));
      }
    }

    // Only after a definite answer: an unknown first outcome must never be followed by a resend.
    if (first.outcomeUnknown) {
      record(
        'duplicate and concurrency probes',
        'skipped: first outcome unknown',
      );
      return;
    }
    record('duplicate document_number', summary(await report(request)));

    const pair = await Promise.all(
      ['2', '3'].map((n) =>
        client.reportDocument(
          context,
          'simplified-invoices',
          invoice(`SPIKE-${run}-${n}`, vat, [line('115.00')]),
        ),
      ),
    );
    record('two reports at once', pair.map(summary));
  },

  async scope(client) {
    const number = `SPIKE-SCOPE-${Date.now().toString(36).toUpperCase()}`;
    const targets = [
      [required('account'), required('vat')],
      [required('account2'), required('vat2')],
    ];
    for (const [account, vat] of targets) {
      const res = await paced(
        client.reportDocument(
          accountContext(account),
          'simplified-invoices',
          invoice(number, vat, [line('115.00')]),
        ),
      );
      record(`same number under ${account}`, summary(res));
    }
  },
};

async function main(): Promise<void> {
  const step = args[0] as Step;
  if (!STEPS.includes(step)) {
    throw new Error(`First argument must be one of: ${STEPS.join(', ')}`);
  }
  if (!args.includes('--run')) {
    console.log(`DRY RUN, nothing contacted. "${step}" would:`);
    for (const item of PLAN[step]) console.log(`  - ${item}`);
    console.log('Add --run to do it against Wafeq SIMULATION.');
    return;
  }

  const client = simulationClient();
  const outDir = resolve(flag('out') ?? join('local', 'zatca-spike'));
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `${step}-${Date.now()}.json`);
  try {
    await steps[step](client, outDir);
  } finally {
    writeFileSync(
      file,
      JSON.stringify(
        { step, environment: 'simulation', at: new Date(), findings },
        null,
        2,
      ),
    );
    console.log(`Report: ${file}`);
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exitCode = 1;
});
