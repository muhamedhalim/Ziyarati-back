/**
 * A local stand-in for Wafeq's ZATCA API (spec 021), written from the PUBLIC documentation only
 * and deliberately importing nothing from `src/`, so a mistake shared by the client and its tests
 * cannot hide.
 *
 * IT IS NOT SANDBOX EVIDENCE. Error body shapes, duplicate-number scope, validation arithmetic and
 * the signed XML are guesses or placeholders; a test passing here says nothing about Wafeq.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export type SimulatedOutcome = 'REPORTED' | 'FAILED' | 'ERROR';

export interface SimulatorFault {
  /** Matched against `"<METHOD> <path>"`, e.g. /POST .*report/. */
  match: RegExp;
  /** `before` = nothing happens; `after` = the request takes effect, then this answer is given. */
  when: 'before' | 'after';
  /** Omit for no answer at all (the client times out). */
  status?: number;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

export interface SimulatorRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: any;
}

interface Account {
  id: string;
  [field: string]: unknown;
}

interface Device {
  id: string;
  common_name: string;
  status: 'active' | 'revoked';
  branch: string;
  connected_account: string;
}

interface Doc {
  kind: string;
  account: string;
  detail: any;
}

/** Only the four values we read, placed as in ZATCA's published sample. Nothing is signed. */
function signedXml(doc: Doc, counter: number): string {
  const digest = (value: string) =>
    createHash('sha256').update(value).digest('base64');
  const { id, document_number: number } = doc.detail.document;
  return [
    '<?xml version="1.0"?><SimulatedInvoice>',
    `<ds:Reference Id="invoiceSignedData"><ds:DigestValue>${digest(id)}</ds:DigestValue></ds:Reference>`,
    `<cbc:ID>${number}</cbc:ID><cbc:UUID>${id.slice(-36)}</cbc:UUID>`,
    `<cac:AdditionalDocumentReference><cbc:ID>ICV</cbc:ID><cbc:UUID>${counter}</cbc:UUID></cac:AdditionalDocumentReference>`,
    `<cac:AdditionalDocumentReference><cbc:ID>PIH</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject>${digest(String(counter - 1))}</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference>`,
    '</SimulatedInvoice>',
  ].join('');
}

export class WafeqSimulator {
  readonly requests: SimulatorRequest[] = [];
  readonly accounts = new Map<string, Account>();
  readonly devices = new Map<string, Device>();
  readonly documents = new Map<string, Doc>();
  /** `document_number` -> what the next report of it does. Default REPORTED. */
  readonly nextOutcome = new Map<string, SimulatedOutcome>();
  readonly validOtps = new Set<string>(['123456']);
  readonly expiredOtps = new Set<string>(['000000']);
  /** Unknown for the real service (plan Q-I1), so a test chooses. */
  duplicateScope: 'account' | 'organization' = 'account';
  /** Added to the VAT `validate` answers, to play a provider that disagrees with us. */
  validationSkewHalalas = 0;
  /** How long each answer takes, so that a test can make requests overlap. */
  latencyMs = 0;

  /** Signed-URL token -> XML: downloads answer 302 to `/storage/<token>`, as Wafeq does. */
  private readonly storage = new Map<string, string>();
  private faults: SimulatorFault[] = [];
  private server?: http.Server;
  baseUrl = '';

  constructor(readonly apiKey = 'zatca_sim_SimulatorKeyNotARealSecret') {}

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) =>
      this.server!.listen(0, '127.0.0.1', resolve),
    );
    const { port } = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}/v1`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
  }

  /** Applies to the next matching request only. */
  fail(fault: SimulatorFault): void {
    this.faults.push(fault);
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (this.latencyMs) {
      await new Promise((r) => setTimeout(r, this.latencyMs));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    const request: SimulatorRequest = {
      method: req.method ?? 'GET',
      path: url.pathname.replace(/^\/v1/, ''),
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body: raw ? JSON.parse(raw) : undefined,
    };
    this.requests.push(request);

    const key = `${request.method} ${request.path}`;
    const index = this.faults.findIndex((f) => f.match.test(key));
    const fault = index >= 0 ? this.faults.splice(index, 1)[0] : undefined;
    const answer = fault?.when === 'before' ? undefined : this.route(request);

    if (fault) {
      if (fault.status === undefined) return; // no response: the client times out
      return send(
        res,
        fault.status,
        fault.rawBody ?? JSON.stringify(fault.body ?? {}),
        fault.headers,
      );
    }
    send(
      res,
      answer!.status,
      typeof answer!.body === 'string'
        ? answer!.body
        : JSON.stringify(answer!.body ?? {}),
      answer!.headers,
    );
  }

  private route(r: SimulatorRequest): {
    status: number;
    body?: unknown;
    headers?: Record<string, string>;
  } {
    // The signed storage URL: no API key needed (and none must be sent).
    const stored = /^\/storage\/([^/]+)$/.exec(r.path);
    if (stored) {
      const xml = this.storage.get(stored[1]);
      return xml ? { status: 200, body: xml } : notFound();
    }
    // As Wafeq answers (observed against simulation, 2026-12-07): a 403, not a 401.
    if (r.headers.authorization !== `Api-Key ${this.apiKey}`) {
      return denied('Invalid API key');
    }
    if (r.headers['x-zatca-environment'] !== 'simulation') {
      return denied('Environment header is missing or invalid');
    }
    const account = r.headers['x-zatca-connected-account-id'] as string;

    if (r.path === '/zatca/usage/') return ok({ simulation: true });

    if (r.path === '/zatca/connected-accounts/') {
      if (r.method === 'GET') return ok(page([...this.accounts.values()], r));
      const created = { ...r.body, id: `zacc_${randomUUID()}` };
      this.accounts.set(created.id, created);
      return { status: 201, body: created };
    }
    let m = /^\/zatca\/connected-accounts\/([^/]+)\/$/.exec(r.path);
    if (m) return found(this.accounts.get(m[1]));

    // Every clinic call names its account; Wafeq refuses one it does not know with a 403.
    if (account !== undefined && !this.accounts.has(account)) {
      return denied(`Connected account with id ${account} does not exist`);
    }

    if (r.path.startsWith('/zatca/devices/'))
      return this.routeDevices(r, account);

    m = /^\/zatca\/(simplified-invoices|simplified-credit-notes)\/(.*)$/.exec(
      r.path,
    );
    if (m) return this.routeDocuments(r, account, m[1], m[2]);
    return notFound();
  }

  private routeDevices(r: SimulatorRequest, account: string) {
    if (r.path === '/zatca/devices/register/') {
      const otp = String(r.body?.otp);
      const refusal = this.refuseOtp(otp);
      if (refusal) return refusal;
      this.validOtps.delete(otp); // single use
      const device: Device = {
        id: `zdev_${randomUUID()}`,
        common_name: r.body.common_name,
        status: 'active',
        branch: (r.headers['x-zatca-branch'] as string) ?? '',
        connected_account: account,
      };
      this.devices.set(device.id, device);
      return ok(device);
    }
    const mine = [...this.devices.values()].filter(
      (d) => d.connected_account === account,
    );
    if (r.path === '/zatca/devices/') {
      const keyword = (r.query.keyword ?? '').toLowerCase();
      return ok(
        page(
          mine.filter((d) => d.common_name.toLowerCase().includes(keyword)),
          r,
        ),
      );
    }
    const m = /^\/zatca\/devices\/([^/]+)\/(renew\/|revoke\/)?$/.exec(r.path);
    const device = mine.find((d) => d.id === m?.[1]);
    if (!device) return found(undefined);
    if (m![2] === 'revoke/') device.status = 'revoked';
    if (m![2] === 'renew/') {
      const refusal = this.refuseOtp(String(r.body?.otp));
      if (refusal) return refusal;
    }
    return ok(device);
  }

  private refuseOtp(otp: string) {
    if (this.expiredOtps.has(otp)) {
      return invalid('otp', 'expired_otp', `The OTP ${otp} has expired.`);
    }
    if (!this.validOtps.has(otp)) {
      // Echoes the OTP on purpose: the client must scrub it.
      return invalid('otp', 'invalid_otp', `The OTP ${otp} is invalid.`);
    }
    return undefined;
  }

  private routeDocuments(
    r: SimulatorRequest,
    account: string,
    kind: string,
    rest: string,
  ): { status: number; body?: unknown; headers?: Record<string, string> } {
    const mine = [...this.documents.values()].filter(
      (d) => d.account === account && d.kind === kind,
    );
    if (rest === 'validate/') {
      return ok(totals(r.body.document, this.validationSkewHalalas));
    }
    if (rest === 'report/') return this.report(r, account, kind);
    if (rest === '') {
      const keyword = r.query.keyword?.toLowerCase();
      const matches = mine.filter((d) => {
        if (r.query.status && d.detail.status !== r.query.status) return false;
        if (!keyword) return true;
        return [
          `reference:${d.detail.reference}`,
          `document.id:${d.detail.document.document_number}`,
          d.detail.reference,
          d.detail.document.document_number,
        ].some((v) => v.toLowerCase() === keyword);
      });
      return ok(
        page(
          matches.map(({ detail }) => ({
            status: detail.status,
            created_ts: detail.created_ts,
            sent_ts: detail.sent_ts,
            reported_ts: detail.reported_ts,
            document: {
              id: detail.document.id,
              document_number: detail.document.document_number,
            },
          })),
          r,
        ),
      );
    }
    const m = /^([^/]+)\/(retry\/|download\/)?$/.exec(rest);
    const doc = mine.find((d) => d.detail.document.id === m?.[1]);
    if (!doc) return found(undefined);
    if (m![2] === 'download/') {
      if (r.query.type !== 'xml') {
        return invalid('type', 'invalid', 'Only xml is simulated.');
      }
      // Observed 2026-12-11: a 302 to a short-lived signed storage URL, not the XML itself.
      const token = randomUUID();
      this.storage.set(token, signedXml(doc, mine.indexOf(doc) + 1));
      return {
        status: 302,
        body: '',
        headers: {
          location: `${this.baseUrl.replace(/\/v1$/, '')}/storage/${token}?X-Goog-Signature=simulated`,
        },
      };
    }
    if (m![2] === 'retry/') {
      if (doc.detail.status !== 'ERROR') {
        return invalid('status', 'invalid', 'Only ERROR documents retry.');
      }
      report(doc.detail);
    }
    return ok(doc.detail);
  }

  private report(r: SimulatorRequest, account: string, kind: string) {
    const input = r.body.document;
    const active = [...this.devices.values()].some(
      (d) => d.connected_account === account && d.status === 'active',
    );
    if (!active) return denied('No active device found');
    const taken = [...this.documents.values()].some(
      (d) =>
        d.kind === kind &&
        (this.duplicateScope === 'organization' || d.account === account) &&
        d.detail.document.document_number === input.document_number &&
        d.detail.status !== 'FAILED',
    );
    if (taken) {
      return invalid(
        'document.document_number',
        'duplicate',
        'A document with this number already exists.',
      );
    }
    const outcome = this.nextOutcome.get(input.document_number) ?? 'REPORTED';
    this.nextOutcome.delete(input.document_number);
    const now = new Date().toISOString();
    const detail: any = {
      status: outcome,
      reference: r.body.reference ?? '',
      metadata: r.body.metadata ?? {},
      qr_code_data: '',
      response: null,
      created_ts: now,
      sent_ts: now,
      reported_ts: null,
      document: {
        id: `zdoc_${randomUUID()}`,
        document_number: input.document_number,
        issue_datetime: input.created_ts ?? now,
        supply_date: input.supply_date,
      },
    };
    if (outcome === 'REPORTED') report(detail);
    if (outcome === 'FAILED') {
      detail.response = {
        status: 400,
        detail: {
          validationResults: {
            status: 'ERROR',
            errorMessages: [{ code: 'SIMULATED', message: 'Rejected.' }],
            warningMessages: [],
          },
        },
      };
    }
    this.documents.set(detail.document.id, { kind, account, detail });
    const status = { REPORTED: 201, FAILED: 400, ERROR: 424 }[outcome];
    return { status, body: detail };
  }
}

function report(detail: any): void {
  detail.status = 'REPORTED';
  detail.reported_ts = new Date().toISOString();
  detail.qr_code_data = Buffer.from('simulated-qr').toString('base64');
}

/**
 * VAT-inclusive totals, rounded per line and per category. This is OUR READING of the rules, so
 * agreeing with it proves nothing about Wafeq: its rounding is unknown until the simulation spike.
 */
function totals(document: any, skew: number) {
  const categories = new Map<string, { net: number; percent: number }>();
  let gross = 0;
  for (const l of document.line_items) {
    const amount = Math.round(Number(l.quantity) * Number(l.unit_price) * 100);
    const percent = Number(l.tax?.percent ?? 0);
    const key = `${l.tax?.type}:${percent}`;
    const group = categories.get(key) ?? { net: 0, percent };
    group.net += Math.round((amount * 100) / (100 + percent));
    categories.set(key, group);
    gross += amount;
  }
  let net = 0;
  let tax = skew;
  for (const group of categories.values()) {
    net += group.net;
    tax += Math.round((group.net * group.percent) / 100);
  }
  return {
    document_number: document.document_number,
    currency: document.currency,
    calculated_total_amount_net: net / 100,
    calculated_total_amount_tax: tax / 100,
    calculated_total_amount_gross: (net + tax) / 100,
    calculated_payable_amount_gross: gross / 100,
  };
}

function page(results: unknown[], r: SimulatorRequest) {
  const size = Number(r.query.page_size ?? 50);
  const number = Number(r.query.page ?? 1);
  return {
    count: results.length,
    next: number * size < results.length ? `page=${number + 1}` : null,
    previous: number > 1 ? `page=${number - 1}` : null,
    results: results.slice((number - 1) * size, number * size),
  };
}

const ok = (body: unknown) => ({ status: 200, body });
/** Wafeq's error envelope, as its simulation returns it (observed 2026-12-07). */
const clientError = (status: number, code: string, detail: string) => ({
  status,
  body: {
    type: 'client_error',
    errors: [{ code, detail, attr: null }],
    metadata: {},
  },
});
const notFound = () => clientError(404, 'not_found', 'Not found.');
const found = (body: unknown) => (body ? ok(body) : notFound());
const denied = (detail: string) =>
  clientError(403, 'permission_denied', detail);
const invalid = (attr: string, code: string, detail: string) => ({
  status: 400,
  body: { type: 'validation_error', errors: [{ attr, code, detail }] },
});

function send(
  res: http.ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(body);
}
