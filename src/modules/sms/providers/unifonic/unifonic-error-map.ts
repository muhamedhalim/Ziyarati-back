import type { SmsSendResult } from '../../sms-provider.interface';

/**
 * Maps a Unifonic HTTP outcome to the seam's closed status set (contracts/sms-provider.md).
 *
 *  - 2xx with `success` true and a message id   → ACCEPTED
 *  - 2xx with `success` false (business refusal) → REJECTED_PERMANENT (provider error code kept
 *    only when it is a short code such as `ER-05`, never a message)
 *  - 400/401/402/403/404/409/410/412/422          → REJECTED_PERMANENT (no retry; 409 = duplicate)
 *  - 429 and 5xx                                   → FAILED_TRANSIENT (SmsService retries once)
 *  - timeout, network error, unreadable 2xx body   → FAILED_TRANSIENT
 */
const PERMANENT_HTTP = new Set([400, 401, 402, 403, 404, 409, 410, 412, 422]);
const PROVIDER_CODE = /^[A-Za-z0-9_-]{1,16}$/;

interface UnifonicBody {
  success?: unknown;
  errorCode?: unknown;
  data?: { MessageID?: unknown; messageId?: unknown } | null;
}

export function mapUnifonicHttp(
  status: number,
  rawBody: string,
): SmsSendResult {
  if (status === 429 || status >= 500) {
    return { status: 'FAILED_TRANSIENT', errorCode: `HTTP_${status}` };
  }
  if (status < 200 || status >= 300) {
    return {
      status:
        PERMANENT_HTTP.has(status) || (status >= 400 && status < 500)
          ? 'REJECTED_PERMANENT'
          : 'FAILED_TRANSIENT',
      errorCode: `HTTP_${status}`,
    };
  }
  let body: UnifonicBody;
  try {
    body = JSON.parse(rawBody) as UnifonicBody;
  } catch {
    return { status: 'FAILED_TRANSIENT', errorCode: 'MALFORMED_RESPONSE' };
  }
  if (!body || typeof body !== 'object') {
    return { status: 'FAILED_TRANSIENT', errorCode: 'MALFORMED_RESPONSE' };
  }
  const success = body.success === true || body.success === 'true';
  if (!success) {
    const code =
      typeof body.errorCode === 'string' && PROVIDER_CODE.test(body.errorCode)
        ? body.errorCode
        : 'REJECTED';
    return { status: 'REJECTED_PERMANENT', errorCode: code };
  }
  const id = body.data?.MessageID ?? body.data?.messageId;
  return {
    status: 'ACCEPTED',
    providerMessageId:
      typeof id === 'string' || typeof id === 'number' ? String(id) : undefined,
  };
}

export function mapUnifonicError(err: unknown): SmsSendResult {
  const e = err as {
    name?: string;
    code?: string;
    cause?: { code?: string };
  } | null;
  const timedOut =
    e?.name === 'TimeoutError' ||
    e?.name === 'AbortError' ||
    e?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    e?.cause?.code === 'UND_ERR_CONNECT_TIMEOUT';
  return {
    status: 'FAILED_TRANSIENT',
    errorCode: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
  };
}
