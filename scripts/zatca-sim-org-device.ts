/**
 * OPERATIONAL script (spec 021) — exercises Wafeq's SIMULATION environment through the
 * ORGANISATION's own device (no `X-ZATCA-Connected-Account-Id`), the one created in the Wafeq UI.
 * Run it by hand; never in CI. It never registers, renews or revokes a device, never creates or
 * changes a connected account, and never touches production: the key comes from
 * `ZatcaConfig.apiKeyFor('simulation')`, which refuses a live key.
 *
 * The seller is the organisation itself (Inovra, `local/zatca-live/profile.json`) and the buyer is
 * an anonymous B2C customer: no clinic's name is ever put on these documents.
 *
 * The documents are built with the APP's own pieces (`computeInvoiceTax`, `buildSimplifiedInvoice`,
 * `buildSimplifiedCreditNote`, `classifyReport`, `readSignedXmlIdentifiers`), so what is tested is
 * what the app would send; only the transport differs (the app's client is account-scoped only).
 *
 *   npx ts-node -T -r tsconfig-paths/register scripts/zatca-sim-org-device.ts \
 *     --device zdev_… --vat 312333535700003 [--corpus 60] --run
 *
 * Without `--run` nothing is contacted. Everything after a surprise halts; nothing is retried
 * except the one deliberate resend after a lookup has proven the first attempt absent.
 */
import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ConfigService } from '@nestjs/config';

import { fromCents, toCents } from '../src/common/utils/money.util';
import { computeInvoiceTax } from '../src/modules/payments/invoice-tax';
import {
  buildSimplifiedCreditNote,
  buildSimplifiedInvoice,
  type ZatcaInvoiceSource,
} from '../src/modules/zatca/documents/zatca-payload.builder';
import { readSignedXmlIdentifiers } from '../src/modules/zatca/documents/signed-xml-identifiers';
import {
  classifyReport,
  classifyStatus,
  sanitizeValidation,
} from '../src/modules/zatca/submission/outcome-classifier';
import {
  WAFEQ_DEFAULT_API_BASE,
  ZatcaConfig,
} from '../src/modules/zatca/zatca.config';
import { scrubValues } from '../src/modules/zatca/wafeq/wafeq-redaction';
import type {
  WafeqDocumentDetail,
  WafeqDocumentKind,
  WafeqErrorItem,
  WafeqResponse,
} from '../src/modules/zatca/wafeq/wafeq-zatca.types';

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const required = (name: string) => {
  const v = flag(name);
  if (!v || v.startsWith('--')) throw new Error(`--${name} is required`);
  return v;
};

// ── Simulation-only transport (mirrors WafeqZatcaClient.call, without an account header) ─────

const base = process.env.WAFEQ_ZATCA_API_BASE?.trim();
if (base && base !== WAFEQ_DEFAULT_API_BASE) {
  throw new Error('WAFEQ_ZATCA_API_BASE must be unset for this script');
}
const config = new ZatcaConfig({
  get: (name: string) =>
    ({
      WAFEQ_ZATCA_MODE: 'simulation',
      WAFEQ_ZATCA_SIMULATION_API_KEY:
        process.env.WAFEQ_ZATCA_SIMULATION_API_KEY,
    })[name],
} as unknown as ConfigService);
const KEY = config.apiKeyFor('simulation'); // throws on a missing or live key

async function call<T>(
  method: 'GET' | 'POST',
  path: string,
  options: { body?: unknown; timeoutMs?: number; text?: boolean } = {},
): Promise<WafeqResponse<T>> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 30_000,
  );
  try {
    let res = await fetch(`${WAFEQ_DEFAULT_API_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Api-Key ${KEY}`,
        'X-ZATCA-Environment': 'simulation',
        Accept: options.text ? '*/*' : 'application/json',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
      redirect: options.text ? 'manual' : 'error',
    });
    // Downloads answer 302 to a signed storage URL: follow it once, https + allow-listed, no key.
    if (options.text && res.status >= 300 && res.status < 400) {
      const target = new URL(
        res.headers.get('location') ?? '',
        WAFEQ_DEFAULT_API_BASE,
      );
      if (
        target.protocol !== 'https:' ||
        target.host !== 'storage.googleapis.com'
      ) {
        throw new Halt(
          `download redirected to an unexpected host: ${target.host}`,
        );
      }
      res = await fetch(target, {
        headers: { Accept: '*/*' },
        signal: controller.signal,
        redirect: 'error',
      });
    }
    const raw = await res.text();
    let parsed: unknown = null;
    if (res.ok && options.text) parsed = raw || null;
    else {
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = null;
      }
      parsed = scrubValues(parsed, [KEY]);
    }
    const unreadable = res.ok && parsed === null;
    const errors = (
      Array.isArray((parsed as { errors?: unknown })?.errors)
        ? (parsed as { errors: WafeqErrorItem[] }).errors
        : []
    ) as WafeqErrorItem[];
    return {
      ok: res.ok && !unreadable,
      status: res.status,
      data: parsed as T,
      outcomeUnknown: unreadable || res.status >= 500,
      transient:
        unreadable || res.status >= 500 || [424, 429].includes(res.status),
      errorCode: unreadable ? 'UNREADABLE_RESPONSE' : errors[0]?.code,
      errors,
      retryAfterSeconds: Number(res.headers.get('retry-after')) || undefined,
    };
  } catch (err) {
    if (err instanceof Halt) throw err;
    const aborted = (err as { name?: string })?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      data: null,
      outcomeUnknown: true,
      transient: true,
      errorCode: aborted ? 'TIMEOUT' : 'UNREACHABLE',
      errors: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

// ── Recording ──────────────────────────────────────────────────────────────────────────────

const findings: Array<{ probe: string; pass?: boolean; result: unknown }> = [];
function record(probe: string, result: unknown, pass?: boolean): void {
  findings.push({ probe, pass, result });
  const mark = pass === undefined ? '•' : pass ? 'PASS' : 'FAIL';
  console.log(`${mark} ${probe}: ${JSON.stringify(result).slice(0, 500)}`);
}
class Halt extends Error {}
function expect(probe: string, ok: boolean, result: unknown): void {
  record(probe, result, ok);
  if (!ok) throw new Halt(`halted at: ${probe}`);
}
const brief = (r: WafeqResponse<unknown>) => ({
  status: r.status,
  outcomeUnknown: r.outcomeUnknown,
  errorCode: r.errorCode,
  errors: r.errors,
});
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GAP_MS = Number(flag('delay-ms') ?? 1200);
let throttled = 0;
/** For calls that file nothing (validate, reads): a 429 is waited out once, then the run halts. */
async function paced<T>(
  make: () => Promise<WafeqResponse<T>>,
): Promise<WafeqResponse<T>> {
  let r = await make();
  if (r.status === 429) {
    throttled += 1;
    const wait = Math.min(r.retryAfterSeconds ?? 30, 90);
    console.log(
      `  429, Retry-After ${r.retryAfterSeconds ?? '-'}s; waiting ${wait}s`,
    );
    await pause(wait * 1000);
    r = await make();
    if (r.status === 429)
      throw new Halt(
        `Wafeq answered 429 twice (Retry-After ${r.retryAfterSeconds ?? '-'})`,
      );
  }
  await pause(GAP_MS);
  return r;
}

// ── Documents, built by the app's own code ───────────────────────────────────────────────

interface Profile {
  vatNumber: string;
  legalNameAr: string;
  legalNameEn: string;
  crNumber: string;
  buildingNumber: string;
  street: string;
  district: string;
  city: string;
  province: string;
  postalCode: string;
}
const profile = JSON.parse(
  readFileSync(resolve('local/zatca-live/profile.json'), 'utf8'),
) as Profile;

const money = (cents: number) => fromCents(cents).toFixed(2);
const DESCRIPTION = 'خدمة اختبار المحاكاة / Simulation test service';

function source(number: string, prices: number[]): ZatcaInvoiceSource {
  const totalCents = prices.reduce((a, b) => a + b, 0);
  const tax = computeInvoiceTax({
    totalCents,
    lines: prices.map((priceCents, i) => ({
      key: String(i),
      priceCents,
      treatment: 'STANDARD' as const,
    })),
  });
  return {
    documentNumber: number,
    currency: 'SAR',
    issuedAt: new Date(),
    totalCents,
    lines: tax.lines.map((l) => ({
      description: DESCRIPTION,
      quantity: 1,
      grossCents: l.grossCents,
      category: l.category,
      rateBp: l.rateBp,
      exemptionReason: l.exemptionReason,
    })),
    supplier: {
      legalNameAr: profile.legalNameAr,
      legalNameEn: profile.legalNameEn,
      crNumber: profile.crNumber,
      buildingNumber: profile.buildingNumber,
      street: profile.street,
      additionalStreet: null,
      district: profile.district,
      city: profile.city,
      postalCode: profile.postalCode,
      province: profile.province,
      countryCode: 'SA',
    },
    buyer: null,
  };
}

type Req = ReturnType<typeof buildSimplifiedInvoice> & {
  reference: string;
  metadata: Record<string, string>;
};
/** Exactly what the submission service adds: our id as reference, and the attempt number. */
function tagged(payload: ReturnType<typeof buildSimplifiedInvoice>): Req {
  const reference = randomUUID();
  return {
    ...payload,
    reference,
    metadata: { zt_doc: reference, zt_attempt: '1', zt_sim_org: '1' },
  };
}

const INV: WafeqDocumentKind = 'simplified-invoices';
const CN: WafeqDocumentKind = 'simplified-credit-notes';
const validate = (req: unknown) =>
  paced(() =>
    call<Record<string, string>>('POST', `/zatca/${INV}/validate/`, {
      body: req,
    }),
  );
const report = (kind: WafeqDocumentKind, req: unknown, timeoutMs?: number) =>
  call<WafeqDocumentDetail>('POST', `/zatca/${kind}/report/`, {
    body: req,
    timeoutMs,
  });
const get = (kind: WafeqDocumentKind, id: string) =>
  paced(() => call<WafeqDocumentDetail>('GET', `/zatca/${kind}/${id}/`));
const list = (kind: WafeqDocumentKind, keyword: string) =>
  paced(() =>
    call<{
      count: number;
      results: Array<{
        status: string;
        document: { id: string; document_number: string };
      }>;
    }>(
      'GET',
      `/zatca/${kind}/?page_size=50&keyword=${encodeURIComponent(keyword)}`,
    ),
  );
const xmlOf = (kind: WafeqDocumentKind, id: string) =>
  paced(() =>
    call<string>('GET', `/zatca/${kind}/${id}/download/?type=xml`, {
      text: true,
    }),
  );

/** Documents holding this number that are not refused: must never exceed one. */
async function liveCount(
  kind: WafeqDocumentKind,
  number: string,
): Promise<number> {
  const r = await list(kind, `document.id:${number}`);
  if (!r.ok || !r.data) throw new Halt(`could not list ${number}`);
  return r.data.results.filter(
    (d) => d.document.document_number === number && d.status !== 'FAILED',
  ).length;
}

/** Waits out PENDING/PROCESSING/QUEUED, reading the document back. */
async function settle(kind: WafeqDocumentKind, id: string) {
  for (let i = 0; i < 20; i += 1) {
    const r = await get(kind, id);
    if (r.ok && classifyStatus(r.data?.status).kind !== 'SUBMITTED') return r;
    await pause(3000);
  }
  return get(kind, id);
}

// ── Signed XML and QR ────────────────────────────────────────────────────────────────────

function texts(xml: string, name: string): string[] {
  const re = new RegExp(
    `<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?>([^<]*)</(?:[\\w.-]+:)?${name}>`,
    'g',
  );
  return [...xml.matchAll(re)].map((m) => m[1].trim());
}
function block(xml: string, name: string): string {
  const m = new RegExp(
    `<(?:[\\w.-]+:)?${name}[\\s>][\\s\\S]*?</(?:[\\w.-]+:)?${name}>`,
  ).exec(xml);
  return m?.[0] ?? '';
}

function decodeQr(b64: string): Record<string, string> {
  const bytes = Buffer.from(b64, 'base64');
  const out: Record<string, string> = {};
  for (let i = 0; i + 2 <= bytes.length; ) {
    const tag = bytes[i];
    const len = bytes[i + 1];
    const value = bytes.subarray(i + 2, i + 2 + len);
    out[String(tag)] = tag <= 7 ? value.toString('utf8') : `<${len} bytes>`;
    i += 2 + len;
  }
  return out;
}

/** Everything the task asks of one filed document: seller, totals, type, UUID, hash, QR. */
function inspect(
  label: string,
  xml: string,
  qr: string,
  expectTotal: string,
  expectTax: string,
  typeCode: string,
) {
  const ids = readSignedXmlIdentifiers(xml);
  const supplier = block(xml, 'AccountingSupplierParty');
  const tlv = decodeQr(qr);
  const qrReference = [
    ...xml.matchAll(
      /<(?:[\w.-]+:)?AdditionalDocumentReference>[\s\S]*?<\/(?:[\w.-]+:)?AdditionalDocumentReference>/g,
    ),
  ]
    .map((m) => m[0])
    .find((b) => texts(b, 'ID').includes('QR'));
  const embeddedQr = qrReference
    ? texts(qrReference, 'EmbeddedDocumentBinaryObject')[0]
    : undefined;
  const checks = {
    uuid: !!ids.uuid,
    counter: ids.counter !== null,
    invoiceHash: !!ids.invoiceHash,
    previousHash: !!ids.previousHash,
    sellerVat: texts(supplier, 'CompanyID').includes(profile.vatNumber),
    sellerName: texts(supplier, 'RegistrationName').some((n) =>
      n.includes(profile.legalNameAr),
    ),
    sellerCrn:
      /schemeID="CRN"[^>]*>\s*7050824320\s*</.test(supplier) ||
      texts(supplier, 'ID').includes(profile.crNumber),
    sellerBuilding: texts(supplier, 'BuildingNumber').includes(
      profile.buildingNumber,
    ),
    sellerPostal: texts(supplier, 'PostalZone').includes(profile.postalCode),
    sellerCity: texts(supplier, 'CityName').includes(profile.city),
    simplifiedType: new RegExp(
      `InvoiceTypeCode[^>]*name="02\\d{5}"[^>]*>${typeCode}<`,
    ).test(xml),
    payable: texts(block(xml, 'LegalMonetaryTotal'), 'PayableAmount').includes(
      expectTotal,
    ),
    taxTotal: texts(xml, 'TaxAmount').includes(expectTax),
    qrEmbeddedEqualsApi: embeddedQr === qr,
    qrSellerVat: tlv['2'] === profile.vatNumber,
    qrTotal: tlv['4'] === expectTotal,
    qrTax: tlv['5'] === expectTax,
    qrHashEqualsXmlHash: !!ids.invoiceHash && tlv['6'] === ids.invoiceHash,
    qrHasSignatureAndKey: !!tlv['7'] && !!tlv['8'],
  };
  const pass = Object.values(checks).every(Boolean);
  record(
    `${label}: signed XML + QR`,
    {
      checks,
      identifiers: ids,
      qr: { ...tlv, '7': tlv['7'] ? `<${tlv['7'].length} chars>` : undefined },
    },
    pass,
  );
  return { ids, pass };
}

// ── The run ──────────────────────────────────────────────────────────────────────────────

const RUN = Date.now().toString(36).toUpperCase();
const OUT = resolve(flag('out') ?? join('local', 'zatca-spike'));
const saved: Record<string, string> = {};

async function fileAndRead(
  label: string,
  kind: WafeqDocumentKind,
  req: Req,
  total: string,
  tax: string,
  typeCode: string,
) {
  const r = await report(kind, req);
  await pause(GAP_MS);
  const outcome = classifyReport(r);
  record(`${label}: report`, {
    ...brief(r),
    outcome,
    validation: sanitizeValidation(r),
  });
  const id = r.data?.document?.id;
  expect(
    `${label}: filed (REPORTED or SUBMITTED)`,
    ['REPORTED', 'SUBMITTED'].includes(outcome.kind) && !!id,
    outcome,
  );
  const back = await settle(kind, id!);
  expect(
    `${label}: read back`,
    back.ok &&
      back.data?.status === 'REPORTED' &&
      back.data.reference === req.reference &&
      back.data.metadata?.zt_doc === req.reference &&
      back.data.document.document_number === req.document.document_number,
    {
      status: back.data?.status,
      reference: back.data?.reference === req.reference,
      metadata: back.data?.metadata,
    },
  );
  const byRef = await list(kind, `reference:${req.reference}`);
  expect(
    `${label}: lookup by reference`,
    byRef.ok &&
      byRef.data?.results.length === 1 &&
      byRef.data.results[0].document.id === id,
    { count: byRef.data?.count },
  );
  const xml = await xmlOf(kind, id!);
  expect(
    `${label}: XML download`,
    xml.ok && typeof xml.data === 'string' && xml.data.includes('<'),
    brief(xml),
  );
  const file = join(OUT, `org-${RUN}-${req.document.document_number}.xml`);
  writeFileSync(file, xml.data!);
  saved[label] = file;
  record(`${label}: XML saved`, {
    file,
    sha256: createHash('sha256').update(xml.data!).digest('hex'),
  });
  const { ids, pass } = inspect(
    label,
    xml.data!,
    back.data!.qr_code_data,
    total,
    tax,
    typeCode,
  );
  if (!pass) throw new Halt(`${label}: XML/QR checks failed`);
  return { id: id!, ids, xml: xml.data! };
}

async function main(): Promise<void> {
  const device = required('device');
  const vat = required('vat');
  if (!args.includes('--run')) {
    console.log(
      'DRY RUN, nothing contacted. Add --run to use Wafeq SIMULATION (organisation device).',
    );
    return;
  }
  mkdirSync(OUT, { recursive: true });

  // A. Preflight: exactly the organisation's device, the seller is the organisation.
  expect(
    'profile is the organisation (Inovra) with --vat',
    profile.vatNumber === vat && profile.legalNameEn === 'Inovra',
    { vat: profile.vatNumber },
  );
  const devices = await paced(() =>
    call<{
      results: Array<{
        id: string;
        status: string;
        connected_account: string | null;
      }>;
    }>('GET', '/zatca/devices/?page_size=50'),
  );
  const live = (devices.data?.results ?? []).filter(
    (d) => d.status !== 'revoked',
  );
  expect(
    'organisation device present and active',
    devices.ok &&
      live.length === 1 &&
      live[0].id === device &&
      live[0].status === 'active' &&
      live[0].connected_account === null,
    devices.data,
  );
  const accountsBefore = await paced(() =>
    call<{ count: number }>('GET', '/zatca/connected-accounts/'),
  );
  record('connected accounts before', { count: accountsBefore.data?.count });

  // B. VAT-inclusive arithmetic: Wafeq's totals against our engine, before filing anything.
  const size = Number(flag('corpus') ?? 30);
  const cases: number[][] = [[1000], [11500], [9999, 1], [333, 333, 334]];
  for (let i = 1; i <= size; i += 1) {
    cases.push(
      Array.from({ length: 1 + (i % 4) }, (_, n) => i * 37 + 1 + n * 101),
    );
  }
  const mismatches: unknown[] = [];
  for (const [n, prices] of cases.entries()) {
    const src = source(`ZT-SIM-ORG-${RUN}-V${n}`, prices);
    const ours = computeInvoiceTax({
      totalCents: src.totalCents,
      lines: prices.map((p, i) => ({
        key: String(i),
        priceCents: p,
        treatment: 'STANDARD',
      })),
    });
    const v = await validate(tagged(buildSimplifiedInvoice(src)));
    const d = v.data ?? {};
    const same =
      v.ok &&
      toCents(Number(d.calculated_total_amount_net)) === ours.taxableCents &&
      toCents(Number(d.calculated_total_amount_tax)) === ours.taxCents &&
      toCents(Number(d.calculated_payable_amount_gross)) === src.totalCents;
    if (!same)
      mismatches.push({
        prices: prices.map(money),
        status: v.status,
        wafeq: d,
        ours: { net: money(ours.taxableCents), tax: money(ours.taxCents) },
        errors: v.errors,
      });
  }
  writeFileSync(
    join(OUT, `org-${RUN}-corpus-mismatches.json`),
    JSON.stringify(mismatches, null, 2),
  );
  record(
    'VAT-inclusive corpus (validate, nothing filed)',
    {
      size: cases.length,
      mismatches: mismatches.length,
      sample: mismatches.slice(0, 2),
    },
    mismatches.length === 0,
  );

  // C-E. One simplified invoice, 115.00 inclusive: filed, read back, XML, UUID, hash, QR, seller.
  const aSrc = source(`ZT-SIM-ORG-${RUN}-A`, [11500]);
  const aReq = tagged(buildSimplifiedInvoice(aSrc));
  const a = await fileAndRead('invoice A', INV, aReq, '115.00', '15.00', '388');

  // F. The same request again (a retry after a lost answer would look like this).
  const dup = await report(INV, aReq);
  await pause(GAP_MS);
  const dupOutcome = classifyReport(dup);
  const dupCount = await liveCount(INV, aSrc.documentNumber);
  record(
    'duplicate: identical resend',
    {
      ...brief(dup),
      outcome: dupOutcome,
      sameDocument: dup.data?.document?.id === a.id,
      liveCount: dupCount,
    },
    dupCount === 1 &&
      (dupOutcome.kind === 'DUPLICATE' ||
        dup.data?.document?.id === a.id ||
        dupOutcome.kind === 'REJECTED'),
  );

  // G. Same number, different reference (another transaction must never take a filed number).
  const clash = await report(
    INV,
    tagged(buildSimplifiedInvoice(source(aSrc.documentNumber, [5000]))),
  );
  await pause(GAP_MS);
  const clashCount = await liveCount(INV, aSrc.documentNumber);
  record(
    'duplicate: same number, other reference',
    { ...brief(clash), outcome: classifyReport(clash), liveCount: clashCount },
    clashCount === 1 && !clash.ok,
  );

  // H. Two reports at once on the one device: both filed, counter and hash chain intact.
  const pair = await Promise.all(
    ['B', 'C'].map((s) => {
      const req = tagged(
        buildSimplifiedInvoice(source(`ZT-SIM-ORG-${RUN}-${s}`, [23000])),
      );
      return report(INV, req).then((r) => ({ req, r }));
    }),
  );
  record(
    'concurrent pair',
    pair.map(({ r }) => ({ ...brief(r), outcome: classifyReport(r) })),
    pair.every(({ r }) =>
      ['REPORTED', 'SUBMITTED'].includes(classifyReport(r).kind),
    ),
  );
  const chain: Array<{
    label: string;
    counter: number | null;
    hash: string | null;
    pih: string | null;
  }> = [
    {
      label: 'A',
      counter: a.ids.counter,
      hash: a.ids.invoiceHash,
      pih: a.ids.previousHash,
    },
  ];
  for (const { req, r } of pair) {
    const id = r.data?.document?.id;
    if (!id) continue;
    await settle(INV, id);
    const x = await xmlOf(INV, id);
    if (x.ok && x.data) {
      writeFileSync(
        join(OUT, `org-${RUN}-${req.document.document_number}.xml`),
        x.data,
      );
      const ids = readSignedXmlIdentifiers(x.data);
      chain.push({
        label: req.document.document_number,
        counter: ids.counter,
        hash: ids.invoiceHash,
        pih: ids.previousHash,
      });
    }
  }
  chain.sort((p, q) => (p.counter ?? 0) - (q.counter ?? 0));
  const linked = chain.every(
    (c, i) =>
      i === 0 ||
      (c.counter === (chain[i - 1].counter ?? -1) + 1 &&
        c.pih === chain[i - 1].hash),
  );
  record('ICV + PIH chain across A, B, C', chain, linked);

  // I. Timeout: the answer is lost; the app looks up by reference and never resends blindly.
  const tReq = tagged(
    buildSimplifiedInvoice(source(`ZT-SIM-ORG-${RUN}-T`, [6900])),
  );
  const lost = await report(INV, tReq, Number(flag('timeout-ms') ?? 150));
  const lostOutcome = classifyReport(lost);
  record(
    'timeout: first attempt',
    { ...brief(lost), outcome: lostOutcome },
    lostOutcome.kind === 'UNKNOWN' || lost.ok,
  );
  let found = lost.ok;
  for (let i = 0; i < 9 && !found; i += 1) {
    await pause(5000);
    const hit = await list(INV, `reference:${tReq.reference}`);
    found = !!hit.data?.results.length;
  }
  if (!found) {
    record('timeout: lookup proved the first attempt absent; one resend', {});
    const again = await report(INV, tReq);
    record(
      'timeout: resend',
      { ...brief(again), outcome: classifyReport(again) },
      ['REPORTED', 'SUBMITTED', 'DUPLICATE'].includes(
        classifyReport(again).kind,
      ),
    );
  } else {
    record(
      'timeout: first attempt found by reference; adopted, nothing resent',
      {},
      true,
    );
  }
  const tCount = await liveCount(INV, tReq.document.document_number);
  record(
    'timeout: exactly one document for the transaction',
    { liveCount: tCount },
    tCount === 1,
  );

  // J. Refusals must never look like success.
  const badRate = tagged(
    buildSimplifiedInvoice(source(`ZT-SIM-ORG-${RUN}-R1`, [11500])),
  );
  badRate.document.line_items[0].tax = { type: 'S', percent: '14' };
  const r1 = await report(INV, badRate);
  await pause(GAP_MS);
  record(
    'rejection: 14 % on a standard line',
    {
      ...brief(r1),
      dataStatus: r1.data?.status,
      outcome: classifyReport(r1),
      validation: sanitizeValidation(r1),
    },
    ['FAILED', 'REJECTED'].includes(classifyReport(r1).kind),
  );
  const noBuilding = tagged(
    buildSimplifiedInvoice(source(`ZT-SIM-ORG-${RUN}-R2`, [11500])),
  );
  delete (
    noBuilding.document.supplier.address as unknown as Record<string, unknown>
  ).building;
  const r2 = await report(INV, noBuilding);
  await pause(GAP_MS);
  record(
    'rejection: supplier without building number',
    { ...brief(r2), dataStatus: r2.data?.status, outcome: classifyReport(r2) },
    ['FAILED', 'REJECTED'].includes(classifyReport(r2).kind),
  );

  // K. A full simplified credit note against invoice A.
  const cnReq = tagged(
    buildSimplifiedCreditNote({
      ...source(`ZT-SIM-ORG-${RUN}-CN`, [11500]),
      referenceDocumentNumber: aSrc.documentNumber,
      paymentMeansCode: '10',
      reason: 'Simulation test refund',
    }),
  );
  const cn = await fileAndRead(
    'credit note CN',
    CN,
    cnReq,
    '115.00',
    '15.00',
    '381',
  );
  record(
    'credit note names invoice A',
    { billingReference: texts(block(cn.xml, 'BillingReference'), 'ID') },
    texts(block(cn.xml, 'BillingReference'), 'ID').includes(
      aSrc.documentNumber,
    ),
  );

  // L. Nothing else changed at Wafeq.
  const devicesAfter = await paced(() =>
    call<{ results: unknown[] }>('GET', '/zatca/devices/?page_size=50'),
  );
  const accountsAfter = await paced(() =>
    call<{ count: number }>('GET', '/zatca/connected-accounts/'),
  );
  record('rate limiting met (429s waited out, read/validate only)', {
    throttled,
  });
  record(
    'no device or connected account created',
    {
      devices: devicesAfter.data?.results.length,
      accounts: accountsAfter.data?.count,
    },
    devicesAfter.data?.results.length === 1 &&
      accountsAfter.data?.count === accountsBefore.data?.count,
  );
}

main()
  .catch((err: Error) => {
    record('HALT', err.message, false);
    process.exitCode = 1;
  })
  .finally(() => {
    const file = join(OUT, `org-${RUN}.json`);
    mkdirSync(OUT, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify(
        {
          environment: 'simulation',
          scope: 'organisation device',
          run: RUN,
          at: new Date(),
          findings,
          saved,
        },
        null,
        2,
      ),
    );
    const failed = findings.filter((f) => f.pass === false).length;
    console.log(
      `\n${findings.filter((f) => f.pass).length} passed, ${failed} failed. Report: ${file}`,
    );
  });
