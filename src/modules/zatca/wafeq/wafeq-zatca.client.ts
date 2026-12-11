import { Injectable, Logger } from '@nestjs/common';

import { ZatcaConfig } from '../zatca.config';
import { scrubValues } from './wafeq-redaction';
import { WafeqConfigError } from './wafeq-zatca.errors';
import type {
  WafeqAccountContext,
  WafeqConnectedAccount,
  WafeqConnectedAccountInput,
  WafeqDevice,
  WafeqDocumentDetail,
  WafeqDocumentKind,
  WafeqDocumentRequest,
  WafeqDocumentStatus,
  WafeqDocumentSummary,
  WafeqErrorItem,
  WafeqPage,
  WafeqPlatformContext,
  WafeqResponse,
  WafeqValidation,
} from './wafeq-zatca.types';

interface CallOptions {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  /** What gets logged: the path with every id replaced. */
  operation: string;
  context: WafeqPlatformContext & Partial<WafeqAccountContext>;
  body?: unknown;
  query?: Record<string, string | number | undefined>;
  timeoutMs?: number;
  /** Exact values to remove from whatever comes back (the OTP). */
  secrets?: string[];
  /** The success body is a document, not JSON. */
  text?: boolean;
  /**
   * Wafeq answers a download with a 302 to a short-lived signed storage URL (observed against
   * simulation 2026-12-11). Only then is one redirect followed — to an allow-listed host, and
   * WITHOUT the API key or any Wafeq header.
   */
  signedRedirect?: boolean;
}

/** Wafeq features this platform must never use: its templates and its delivery channels. */
const FORBIDDEN_DOCUMENT_FIELDS = ['template', 'channels'] as const;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;
/** Where Wafeq's signed download URLs point (Google Cloud Storage). */
const SIGNED_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'storage.googleapis.com',
]);

/**
 * The single seam between ZiyaraTech and Wafeq's ZATCA API.
 *
 * It never retries: a retried POST could file a document twice, and only the caller knows how to
 * look the first attempt up. It never logs a key, an OTP, a header or a body — only method,
 * operation template, environment, HTTP status and Wafeq's error code. It has no way to ask for
 * Wafeq's PDF: `downloadDocumentXml` is the only download.
 */
@Injectable()
export class WafeqZatcaClient {
  private readonly logger = new Logger('WafeqZatcaClient');

  constructor(private readonly config: ZatcaConfig) {}

  // ── Platform ──────────────────────────────────────────────────────────────

  getUsage(
    context: WafeqPlatformContext,
  ): Promise<WafeqResponse<Record<string, unknown>>> {
    return this.call({
      method: 'GET',
      path: '/zatca/usage/',
      operation: '/zatca/usage/',
      context: platformOnly(context),
    });
  }

  listConnectedAccounts(
    context: WafeqPlatformContext,
    page: { page?: number; pageSize?: number } = {},
  ): Promise<WafeqResponse<WafeqPage<WafeqConnectedAccount>>> {
    return this.call({
      method: 'GET',
      path: '/zatca/connected-accounts/',
      operation: '/zatca/connected-accounts/',
      context: platformOnly(context),
      query: { page: page.page, page_size: page.pageSize },
    });
  }

  createConnectedAccount(
    context: WafeqPlatformContext,
    input: WafeqConnectedAccountInput,
  ): Promise<WafeqResponse<WafeqConnectedAccount>> {
    return this.call({
      method: 'POST',
      path: '/zatca/connected-accounts/',
      operation: '/zatca/connected-accounts/',
      context: platformOnly(context),
      body: input,
    });
  }

  /** `PATCH`: only the fields given change. Wafeq allows it with a simulation key. */
  updateConnectedAccount(
    context: WafeqPlatformContext,
    id: string,
    changes: Partial<WafeqConnectedAccountInput>,
  ): Promise<WafeqResponse<WafeqConnectedAccount>> {
    return this.call({
      method: 'PATCH',
      path: `/zatca/connected-accounts/${segment(id)}/`,
      operation: '/zatca/connected-accounts/:id/',
      context: platformOnly(context),
      body: changes,
    });
  }

  getConnectedAccount(
    context: WafeqPlatformContext,
    id: string,
  ): Promise<WafeqResponse<WafeqConnectedAccount>> {
    return this.call({
      method: 'GET',
      path: `/zatca/connected-accounts/${segment(id)}/`,
      operation: '/zatca/connected-accounts/:id/',
      context: platformOnly(context),
    });
  }

  // ── Devices ───────────────────────────────────────────────────────────────

  /** The OTP is single-use: it goes into this one request and is scrubbed from the answer. */
  async registerDevice(
    context: WafeqAccountContext,
    input: { commonName: string; otp: string },
  ): Promise<WafeqResponse<WafeqDevice>> {
    return this.call({
      method: 'POST',
      path: '/zatca/devices/register/',
      operation: '/zatca/devices/register/',
      context: account(context),
      body: { common_name: input.commonName, otp: input.otp },
      timeoutMs: this.config.registerTimeoutMs,
      secrets: [input.otp],
    });
  }

  async renewDevice(
    context: WafeqAccountContext,
    deviceId: string,
    otp: string,
  ): Promise<WafeqResponse<WafeqDevice>> {
    return this.call({
      method: 'POST',
      path: `/zatca/devices/${segment(deviceId)}/renew/`,
      operation: '/zatca/devices/:id/renew/',
      context: account(context),
      body: { otp },
      timeoutMs: this.config.registerTimeoutMs,
      secrets: [otp],
    });
  }

  /** Irreversible at Wafeq: a revoked device needs a new registration and a new OTP. */
  async revokeDevice(
    context: WafeqAccountContext,
    deviceId: string,
  ): Promise<WafeqResponse<WafeqDevice>> {
    return this.call({
      method: 'POST',
      path: `/zatca/devices/${segment(deviceId)}/revoke/`,
      operation: '/zatca/devices/:id/revoke/',
      context: account(context),
    });
  }

  /** `keyword` is a CONTAINS match on `common_name`: compare names exactly on the result. */
  async listDevices(
    context: WafeqAccountContext,
    filter: { keyword?: string; page?: number; pageSize?: number } = {},
  ): Promise<WafeqResponse<WafeqPage<WafeqDevice>>> {
    return this.call({
      method: 'GET',
      path: '/zatca/devices/',
      operation: '/zatca/devices/',
      context: account(context),
      query: {
        keyword: filter.keyword,
        page: filter.page,
        page_size: filter.pageSize,
      },
    });
  }

  async getDevice(
    context: WafeqAccountContext,
    deviceId: string,
  ): Promise<WafeqResponse<WafeqDevice>> {
    return this.call({
      method: 'GET',
      path: `/zatca/devices/${segment(deviceId)}/`,
      operation: '/zatca/devices/:id/',
      context: account(context),
    });
  }

  // ── Documents ─────────────────────────────────────────────────────────────

  /** Checks a document and returns Wafeq's totals without filing it. */
  async validateDocument(
    context: WafeqAccountContext,
    kind: WafeqDocumentKind,
    request: WafeqDocumentRequest,
  ): Promise<WafeqResponse<WafeqValidation>> {
    return this.call({
      method: 'POST',
      path: `/zatca/${kind}/validate/`,
      operation: `/zatca/${kind}/validate/`,
      context: account(context),
      body: ownedPresentation(request),
    });
  }

  /** Files a document with ZATCA and waits for the answer. */
  async reportDocument(
    context: WafeqAccountContext,
    kind: WafeqDocumentKind,
    request: WafeqDocumentRequest,
  ): Promise<WafeqResponse<WafeqDocumentDetail>> {
    return this.call({
      method: 'POST',
      path: `/zatca/${kind}/report/`,
      operation: `/zatca/${kind}/report/`,
      context: account(context),
      body: ownedPresentation(request),
    });
  }

  async getDocument(
    context: WafeqAccountContext,
    kind: WafeqDocumentKind,
    id: string,
  ): Promise<WafeqResponse<WafeqDocumentDetail>> {
    return this.call({
      method: 'GET',
      path: `/zatca/${kind}/${segment(id)}/`,
      operation: `/zatca/${kind}/:id/`,
      context: account(context),
    });
  }

  /** `keyword` is an EXACT match, e.g. `reference:<id>` or `document.id:<number>`. */
  async listDocuments(
    context: WafeqAccountContext,
    kind: WafeqDocumentKind,
    filter: {
      keyword?: string;
      status?: WafeqDocumentStatus;
      page?: number;
      pageSize?: number;
    } = {},
  ): Promise<WafeqResponse<WafeqPage<WafeqDocumentSummary>>> {
    return this.call({
      method: 'GET',
      path: `/zatca/${kind}/`,
      operation: `/zatca/${kind}/`,
      context: account(context),
      query: {
        keyword: filter.keyword,
        status: filter.status,
        page: filter.page,
        page_size: filter.pageSize,
      },
    });
  }

  /** Only for a document in `ERROR`; Wafeq refuses it for `FAILED`. */
  async retryDocument(
    context: WafeqAccountContext,
    kind: WafeqDocumentKind,
    id: string,
  ): Promise<WafeqResponse<WafeqDocumentDetail>> {
    return this.call({
      method: 'POST',
      path: `/zatca/${kind}/${segment(id)}/retry/`,
      operation: `/zatca/${kind}/:id/retry/`,
      context: account(context),
    });
  }

  /** The signed XML, the legal electronic document. `data` is the XML text on success. */
  async downloadDocumentXml(
    context: WafeqAccountContext,
    kind: WafeqDocumentKind,
    id: string,
  ): Promise<WafeqResponse<string>> {
    return this.call({
      method: 'GET',
      path: `/zatca/${kind}/${segment(id)}/download/`,
      operation: `/zatca/${kind}/:id/download/`,
      context: account(context),
      query: { type: 'xml' },
      text: true,
      signedRedirect: true,
    });
  }

  // ── Transport ─────────────────────────────────────────────────────────────

  private async call<T>(options: CallOptions): Promise<WafeqResponse<T>> {
    const { method, operation, context } = options;
    // Throws before any I/O when this deployment may not use this environment.
    const apiKey = this.config.apiKeyFor(context.environment);

    const headers: Record<string, string> = {
      Authorization: `Api-Key ${apiKey}`,
      'X-ZATCA-Environment': context.environment,
      Accept: options.text ? '*/*' : 'application/json',
    };
    if (context.connectedAccountId) {
      headers['X-ZATCA-Connected-Account-Id'] = context.connectedAccountId;
    }
    if (context.branch) headers['X-ZATCA-Branch'] = context.branch;
    if (this.config.organizationId) {
      headers['X-Wafeq-Organization'] = this.config.organizationId;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== '') query.set(key, String(value));
    }
    const url = `${this.config.apiBase}${options.path}${query.size ? `?${query.toString()}` : ''}`;
    const label = `Wafeq ${method} ${operation} [${context.environment}]`;
    const secrets = [apiKey, ...(options.secrets ?? [])];

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      options.timeoutMs ?? this.config.timeoutMs,
    );
    try {
      let res = await globalThis.fetch(url, {
        method,
        headers,
        body:
          options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
        // A followed redirect would carry the API key to wherever it points.
        redirect: options.signedRedirect ? 'manual' : 'error',
      });
      if (options.signedRedirect && res.status >= 300 && res.status < 400) {
        const target = signedDownloadTarget(res.headers.get('location'), url);
        await res.body?.cancel().catch(() => undefined);
        if (!target) {
          this.logger.warn(`${label} -> ${res.status} (REDIRECT_REFUSED)`);
          return {
            ok: false,
            status: res.status,
            data: null,
            outcomeUnknown: false,
            transient: false,
            errorCode: 'REDIRECT_REFUSED',
            errors: [],
          };
        }
        // A signed URL carries its own authorisation: nothing of ours goes with it.
        res = await globalThis.fetch(target, {
          method: 'GET',
          headers: { Accept: '*/*' },
          signal: controller.signal,
          redirect: 'error',
        });
      }
      const raw = await res.text();
      const parsed =
        res.ok && options.text ? raw || null : scrubValues(parse(raw), secrets);
      const unreadable = res.ok && parsed === null;
      const unknown = unreadable || res.status >= 500;
      const errors = errorItems(parsed);
      const errorCode = unreadable ? 'UNREADABLE_RESPONSE' : errors[0]?.code;
      if (!res.ok || unreadable) {
        this.logger.warn(
          `${label} -> ${res.status}${errorCode ? ` (${logSafe(errorCode)})` : ''}`,
        );
      }
      return {
        ok: res.ok && !unreadable,
        status: res.status,
        data: parsed as T | null,
        outcomeUnknown: unknown,
        transient: unknown || res.status === 424 || res.status === 429,
        errorCode,
        errors,
        retryAfterSeconds: retryAfter(res.headers.get('retry-after')),
      };
    } catch (err) {
      const aborted = (err as { name?: string })?.name === 'AbortError';
      const errorCode = aborted ? 'TIMEOUT' : 'UNREACHABLE';
      // The error object is not logged: undici puts request details in it.
      this.logger.error(`${label} ${aborted ? 'timed out' : 'unreachable'}`);
      return {
        ok: false,
        status: 0,
        data: null,
        outcomeUnknown: true,
        transient: true,
        errorCode,
        errors: [],
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * The one redirect a download may follow: https to an allow-listed storage host, or the API's own
 * origin when that is a loopback simulator. Anything else (another host, plain http, credentials in
 * the URL, no Location) is refused.
 */
function signedDownloadTarget(
  location: string | null,
  from: string,
): string | undefined {
  if (!location) return undefined;
  let target: URL;
  try {
    target = new URL(location, from);
  } catch {
    return undefined;
  }
  if (target.username || target.password) return undefined;
  const origin = new URL(from);
  if (target.protocol === 'https:' && SIGNED_DOWNLOAD_HOSTS.has(target.host)) {
    return target.toString();
  }
  const loopback =
    origin.protocol === 'http:' &&
    /^(127\.0\.0\.1|localhost)$/.test(origin.hostname);
  return loopback && target.origin === origin.origin
    ? target.toString()
    : undefined;
}

/** Platform calls never carry a clinic header, whatever object the caller passes. */
function platformOnly(context: WafeqPlatformContext): WafeqPlatformContext {
  return { environment: context.environment };
}

function account(context: WafeqAccountContext): WafeqAccountContext {
  if (!context.connectedAccountId?.trim()) {
    throw invalid('A connected account id is required');
  }
  if (!PRINTABLE_ASCII.test(context.connectedAccountId)) {
    throw invalid('The connected account id is not a valid header value');
  }
  if (context.branch && !PRINTABLE_ASCII.test(context.branch)) {
    throw invalid('X-ZATCA-Branch must be printable ASCII');
  }
  return context;
}

function ownedPresentation(
  request: WafeqDocumentRequest,
): WafeqDocumentRequest {
  for (const field of FORBIDDEN_DOCUMENT_FIELDS) {
    if (field in (request as unknown as Record<string, unknown>)) {
      throw invalid(`"${field}" must not be sent to Wafeq`);
    }
  }
  return request;
}

function segment(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id ?? '')) {
    throw invalid('Invalid Wafeq identifier');
  }
  return id;
}

function invalid(message: string): WafeqConfigError {
  return new WafeqConfigError('INVALID_REQUEST', message);
}

function parse(raw: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * Wafeq's validation errors are `{ type, errors: [{attr, code, detail}] }` and its 403 is a bare
 * `{attr, code, detail}`. Other shapes are undocumented and simply yield no items.
 */
function errorItems(body: unknown): WafeqErrorItem[] {
  if (!body || typeof body !== 'object') return [];
  const record = body as Record<string, unknown>;
  const list = Array.isArray(record.errors)
    ? record.errors
    : typeof record.code === 'string'
      ? [record]
      : [];
  return list
    .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
    .map((e) => ({
      attr: typeof e.attr === 'string' ? e.attr : undefined,
      code: typeof e.code === 'string' ? e.code : undefined,
      detail: typeof e.detail === 'string' ? e.detail : undefined,
    }));
}

/** An error code is a machine token; anything else is not written to a log. */
function logSafe(code: string): string {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : 'unrecognised';
}

function retryAfter(value: string | null): number | undefined {
  const n = Number(value);
  return value && Number.isFinite(n) && n >= 0 ? n : undefined;
}
