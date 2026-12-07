import type {
  WafeqDocumentDetail,
  WafeqResponse,
} from '../wafeq/wafeq-zatca.types';
import { classifyReport, sanitizeValidation } from './outcome-classifier';

const response = (
  status: number,
  over: Partial<WafeqResponse<WafeqDocumentDetail>> = {},
  documentStatus?: string,
): WafeqResponse<WafeqDocumentDetail> => ({
  ok: status >= 200 && status < 300,
  status,
  data: documentStatus
    ? ({ status: documentStatus } as WafeqDocumentDetail)
    : null,
  outcomeUnknown: status === 0 || status >= 500,
  transient: false,
  errors: [],
  ...over,
});

describe('classifyReport', () => {
  it('tells a refused API key from a missing device (both are Wafeq 403s)', () => {
    // Body shape observed from api.wafeq.com on 2026-12-07.
    const badKey = response(403, {
      errors: [{ code: 'permission_denied', detail: 'Invalid API key' }],
    });
    expect(classifyReport(badKey)).toEqual({
      kind: 'BLOCKED',
      reason: 'PROVIDER_AUTH',
    });
    const noDevice = response(403, {
      errors: [{ code: 'permission_denied', detail: 'No active device found' }],
    });
    expect(classifyReport(noDevice)).toEqual({
      kind: 'BLOCKED',
      reason: 'PERMISSION_DENIED',
    });
  });

  it('says the provider no longer knows the account, rather than blaming the device', () => {
    // Wording observed from Wafeq simulation on 2026-12-07 for an unknown connected account,
    // on devices, documents, validate and download alike.
    const goneAccount = response(403, {
      errors: [
        {
          code: 'permission_denied',
          detail:
            'Connected account with id 87a66192-52e3-4f93-b69e-59af8d66a73f does not exist',
        },
      ],
    });
    expect(classifyReport(goneAccount)).toEqual({
      kind: 'BLOCKED',
      reason: 'PROVIDER_NOT_FOUND',
    });
    // And a retrieve of an unknown id (also observed): 404 `not_found`.
    const missing = response(404, {
      errors: [{ code: 'not_found', detail: 'Not found.' }],
    });
    expect(classifyReport(missing)).toEqual({
      kind: 'BLOCKED',
      reason: 'PROVIDER_NOT_FOUND',
    });
  });

  it.each<[string, WafeqResponse<WafeqDocumentDetail>, string]>([
    ['201 REPORTED', response(201, {}, 'REPORTED'), 'REPORTED'],
    ['201 QUEUED', response(201, {}, 'QUEUED'), 'SUBMITTED'],
    ['201 PROCESSING', response(201, {}, 'PROCESSING'), 'SUBMITTED'],
    ['201 ERROR', response(201, {}, 'ERROR'), 'ERROR'],
    ['201 without a status', response(201), 'UNKNOWN'],
    ['424', response(424, {}, 'ERROR'), 'ERROR'],
    ['400 FAILED', response(400, {}, 'FAILED'), 'FAILED'],
    ['400 validation', response(400), 'REJECTED'],
    ['401', response(401), 'BLOCKED'],
    ['402', response(402), 'BLOCKED'],
    ['403', response(403), 'BLOCKED'],
    ['429', response(429), 'BACKOFF'],
    ['no answer', response(0), 'UNKNOWN'],
    ['500', response(500), 'UNKNOWN'],
  ])('%s -> %s', (_name, input, kind) => {
    expect(classifyReport(input).kind).toBe(kind);
  });

  it('treats a taken document number as a question, not a refusal', () => {
    const taken = response(400, {
      errors: [{ attr: 'document.document_number', code: 'duplicate' }],
    });
    expect(classifyReport(taken).kind).toBe('DUPLICATE');
  });

  it('keeps codes and wording, without identity numbers', () => {
    const refused = response(400, {
      errors: [{ attr: 'customer', code: 'invalid', detail: 'ID 1012345678.' }],
    });
    expect(sanitizeValidation(refused)).toEqual({
      errors: [{ attr: 'customer', code: 'invalid', message: 'ID #.' }],
      warnings: [],
    });
  });
});
