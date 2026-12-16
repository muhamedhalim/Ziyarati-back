import {
  classifyMetaFailure,
  type SendFailureClass,
} from '../notifications/meta-error-classification';
import { WHATSAPP_DELIVERY_STATUS } from './whatsapp.constants';

/**
 * What a business-initiated WhatsApp template send RETURNED, in one meaning,
 * for every outbound caller (audit 6.4, the outbound-message seam):
 * notification dispatch, workflow actions and campaign delivery. All three
 * send through the one seam (`WhatsappExecutionService.sendTemplateMessage`);
 * before this, each re-read its loosely typed result with its own checks.
 *
 * What stays per caller, on purpose, because the outcome models differ:
 *   - notifications retry a transient failure, park an uncertain one, and may
 *     fall back to email after a permanent one;
 *   - campaigns settle a recipient and drive the run counters;
 *   - a workflow action records SUCCEEDED / FAILED for its run.
 * Thrown refusals (opt-out, consent, quota, a bad template) are also each
 * caller's own decision and are not interpreted here.
 *
 * The meanings:
 *   - SENT       Meta accepted it, and we hold its message id. The seam never
 *                reports SENT without an id (a 2xx with no id is AMBIGUOUS at
 *                the provider); if it ever did, it is treated as UNCERTAIN,
 *                because a message we cannot link must not be sent again.
 *   - DUPLICATE  another attempt already claimed this log row (only when the
 *                caller passed a claim); nothing was sent by this call.
 *   - UNCERTAIN  the request may have reached Meta (timeout / reset): never
 *                resend automatically.
 *   - FAILED     Meta, or the seam, refused it. `retry` says whether the same
 *                call can succeed later, from Meta's numeric code; `unknown`
 *                when there was no code (each caller keeps its own default).
 */
export type TemplateSendOutcome =
  | { kind: 'SENT'; providerMessageId: string; logId?: string }
  | { kind: 'DUPLICATE'; logId?: string }
  | { kind: 'UNCERTAIN'; error?: string; logId?: string }
  | {
      kind: 'FAILED';
      error?: string;
      metaCode?: number;
      retry: SendFailureClass | 'unknown';
      logId?: string;
    };

/** The fields of the seam's result this reads (structural, so mocks fit). */
export interface TemplateSendResultLike {
  status?: string;
  providerMessageId?: string | null;
  error?: string | null;
  errorCode?: number | null;
  ambiguous?: boolean;
  duplicate?: boolean;
  logId?: string | null;
}

export function interpretTemplateSend(
  res: TemplateSendResultLike | null | undefined,
): TemplateSendOutcome {
  const logId = res?.logId ?? undefined;
  const error = res?.error ?? undefined;
  if (res?.duplicate === true) return { kind: 'DUPLICATE', logId };
  if (res?.status === WHATSAPP_DELIVERY_STATUS.SENT) {
    return res.providerMessageId
      ? { kind: 'SENT', providerMessageId: res.providerMessageId, logId }
      : { kind: 'UNCERTAIN', error, logId };
  }
  if (res?.ambiguous === true) return { kind: 'UNCERTAIN', error, logId };
  const metaCode =
    typeof res?.errorCode === 'number' ? res.errorCode : undefined;
  return {
    kind: 'FAILED',
    error,
    metaCode,
    retry: metaCode === undefined ? 'unknown' : classifyMetaFailure(metaCode),
    logId,
  };
}
