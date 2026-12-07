import type {
  ZatcaValidationMessage,
  ZatcaValidationResult,
} from '../../../entities/Zatca/ZatcaDocument';
import type {
  WafeqDocumentDetail,
  WafeqResponse,
} from '../wafeq/wafeq-zatca.types';
import { failureCode } from '../onboarding/zatca-refusal';

/**
 * What one answer to a report means for the document (spec 021, plan §D.6). Pure, and the only
 * place that reads Wafeq's statuses. When in doubt the answer is UNKNOWN: the document is looked up
 * before anything is sent again.
 */
export type ReportOutcome =
  | { kind: 'REPORTED' | 'SUBMITTED' | 'ERROR' }
  /** ZATCA refused it (`FAILED`), or Wafeq refused it before saving anything (`REJECTED`). */
  | { kind: 'FAILED' | 'REJECTED'; reason: string }
  | { kind: 'BLOCKED'; reason: string }
  /** The provider already has this number: find out what it holds. */
  | { kind: 'DUPLICATE' }
  /** Nothing was filed; try later. */
  | { kind: 'BACKOFF'; reason: string; retryAfterSeconds?: number }
  | { kind: 'UNKNOWN'; reason: string };

export function classifyReport(
  response: WafeqResponse<WafeqDocumentDetail>,
): ReportOutcome {
  const status = response.data?.status;
  if (response.status === 424) return { kind: 'ERROR' };
  if (response.outcomeUnknown) {
    return { kind: 'UNKNOWN', reason: 'OUTCOME_UNKNOWN' };
  }
  if (response.ok) return classifyStatus(status);
  if (status === 'FAILED') return { kind: 'FAILED', reason: 'ZATCA_REJECTED' };
  return (
    classifyRefusal(response) ??
    (isDuplicate(response)
      ? { kind: 'DUPLICATE' }
      : { kind: 'REJECTED', reason: failureCode(response) })
  );
}

/** The status a stored document reports, whether it came from a report, a list or a retrieve. */
export function classifyStatus(status: unknown): ReportOutcome {
  switch (status) {
    case 'REPORTED':
      return { kind: 'REPORTED' };
    case 'QUEUED':
    case 'PROCESSING':
    case 'PENDING':
      return { kind: 'SUBMITTED' };
    case 'ERROR':
      return { kind: 'ERROR' };
    case 'FAILED':
      return { kind: 'FAILED', reason: 'ZATCA_REJECTED' };
    default:
      return { kind: 'UNKNOWN', reason: 'UNRECOGNISED_STATUS' };
  }
}

/** Refusals that say nothing about the document itself. Undefined when it is about the document. */
export function classifyRefusal(
  response: WafeqResponse<unknown>,
): ReportOutcome | undefined {
  switch (response.status) {
    case 401:
      return { kind: 'BLOCKED', reason: 'PROVIDER_AUTH' };
    case 402:
      return { kind: 'BLOCKED', reason: 'PAYMENT_REQUIRED' };
    case 403: {
      // Wafeq answers three different problems with 403 `permission_denied` (observed against
      // simulation 2026-12-07): "Invalid API key", "Connected account with id … does not exist"
      // and "No active device found". Only the wording tells them apart.
      const said = (pattern: RegExp) =>
        response.errors.some((e) => pattern.test(e.detail ?? ''));
      return {
        kind: 'BLOCKED',
        reason: said(/api key|authorization|token/i)
          ? 'PROVIDER_AUTH'
          : said(/connected account\b.*\bdoes not exist/i)
            ? 'PROVIDER_NOT_FOUND'
            : 'PERMISSION_DENIED',
      };
    }
    case 404:
      return { kind: 'BLOCKED', reason: 'PROVIDER_NOT_FOUND' };
    case 429:
      return {
        kind: 'BACKOFF',
        reason: 'THROTTLED',
        retryAfterSeconds: response.retryAfterSeconds,
      };
    default:
      return undefined;
  }
}

/** Wafeq's wording for a taken number is not documented; a missed match is caught by the lookup. */
function isDuplicate(response: WafeqResponse<unknown>): boolean {
  return response.errors.some(
    (e) =>
      /document_number/i.test(e.attr ?? '') &&
      /duplicate|unique|exists|already/i.test(`${e.code} ${e.detail}`),
  );
}

const MAX_MESSAGES = 20;

/** Codes and wording only, bounded, with anything that looks like an identity number removed. */
export function sanitizeValidation(
  response: WafeqResponse<unknown>,
): ZatcaValidationResult | null {
  const data = response.data as Partial<WafeqDocumentDetail> | null;
  const results = (
    data?.response as
      | { detail?: { validationResults?: Record<string, unknown> } }
      | null
      | undefined
  )?.detail?.validationResults;
  const errors = [
    ...messages(results?.errorMessages),
    ...(response.ok
      ? []
      : response.errors.map((e) =>
          clean({ code: e.code, attr: e.attr, message: e.detail }),
        )),
  ].slice(0, MAX_MESSAGES);
  const warnings = messages(results?.warningMessages).slice(0, MAX_MESSAGES);
  return errors.length || warnings.length ? { errors, warnings } : null;
}

function messages(list: unknown): ZatcaValidationMessage[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
    .map((m) => clean({ code: m.code, message: m.message }));
}

function clean(input: Record<string, unknown>): ZatcaValidationMessage {
  const out: ZatcaValidationMessage = {};
  for (const key of ['code', 'attr', 'message'] as const) {
    const value = input[key];
    if (typeof value === 'string' && value) {
      out[key] = value.replace(/\d{9,}/g, '#').slice(0, 300);
    }
  }
  return out;
}
