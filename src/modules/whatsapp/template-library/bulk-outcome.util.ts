import { AppError, ErrorCode } from '../../../common/errors';
import type { MetaErrorPublicContext } from '../meta/meta-graph.client';

/**
 * How a library bulk run reads a refused template submit. Shared by the
 * background bulk job (`WhatsappTemplateBulkJobService`) — the one place that
 * submits many templates — so the stop rules are written once.
 *
 * Meta answers after which no further template of the run can succeed (or may
 * only make things worse):
 *  - 190 / 200 / 10: the token or its permissions are broken for every call;
 *  - 2388019 (subcode) or "limit" in Meta's own words: the WABA is at its
 *    template cap (250 unverified / 6,000 verified) or hourly creation cap;
 *  - timeout / network with no adoption by name: the outcome is unknown —
 *    never pile on.
 * Throttled / unavailable answers are TRANSIENT: the run backs off and resumes.
 */
const STOPPING_META_CODES = new Set([190, 200, 10]);
const TEMPLATE_LIMIT_SUBCODE = 2388019;

export const BULK_STOP_REASON = {
  OUTCOME_UNKNOWN: 'META_OUTCOME_UNKNOWN',
  RATE_LIMITED: 'META_RATE_LIMITED',
  UNAVAILABLE: 'META_UNAVAILABLE',
  ACCESS_DENIED: 'META_ACCESS_DENIED',
  TEMPLATE_LIMIT: 'META_TEMPLATE_LIMIT',
} as const;
export type BulkStopReason =
  (typeof BULK_STOP_REASON)[keyof typeof BULK_STOP_REASON];

/** Reasons worth waiting out and retrying (nothing was created by that call). */
export const TRANSIENT_STOP_REASONS: ReadonlySet<string> = new Set([
  BULK_STOP_REASON.RATE_LIMITED,
  BULK_STOP_REASON.UNAVAILABLE,
]);

/** Meta's words for a WABA-wide template cap (not a per-template length rule). */
function isTemplateCapText(text: string): boolean {
  return /\blimit\b/i.test(text) && !/character|length|parameter/i.test(text);
}

/** The reason to stop calling Meta for the rest of the run, or `null` to go on. */
export function bulkStoppingReason(err: unknown): BulkStopReason | null {
  const meta = (err as AppError)?.publicContext?.meta as
    | (MetaErrorPublicContext & { outcomeUnknown?: boolean })
    | undefined;
  if (!meta) return null;
  if (meta.outcomeUnknown || meta.kind === 'timeout' || meta.kind === 'network')
    return BULK_STOP_REASON.OUTCOME_UNKNOWN;
  if (meta.kind === 'rate_limited') return BULK_STOP_REASON.RATE_LIMITED;
  if (meta.kind === 'unavailable') return BULK_STOP_REASON.UNAVAILABLE;
  if (meta.metaCode !== undefined && STOPPING_META_CODES.has(meta.metaCode))
    return BULK_STOP_REASON.ACCESS_DENIED;
  if (
    meta.metaSubcode === TEMPLATE_LIMIT_SUBCODE ||
    isTemplateCapText(`${meta.metaTitle ?? ''} ${meta.metaDetail ?? ''}`)
  )
    return BULK_STOP_REASON.TEMPLATE_LIMIT;
  return null;
}

export interface BulkItemError {
  code: string;
  message: string;
  reason?: string;
}

/**
 * A refusal as stored on a bulk item: the AppError's code, message and stable
 * `reason`. An unexpected error's text is never echoed (it may carry internals).
 */
export function bulkItemError(
  err: unknown,
  onUnexpected?: (message: string) => void,
): BulkItemError {
  if (err instanceof AppError) {
    const reason = (err.publicContext as { reason?: unknown } | undefined)
      ?.reason;
    return {
      code: String(err.code),
      message: err.message,
      ...(typeof reason === 'string' ? { reason } : {}),
    };
  }
  onUnexpected?.((err as Error)?.message ?? String(err));
  return { code: ErrorCode.INTERNAL_ERROR, message: 'Unexpected error' };
}
