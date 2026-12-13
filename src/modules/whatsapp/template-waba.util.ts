import { AppError, ErrorCode } from '../../common/errors';
import type { WhatsappTemplate } from '../../entities/WhatsApp/WhatsappTemplate';

/**
 * The ONE rule for "may this template go out through this number": the
 * template's WhatsApp Business Account and the sender's must both be known and
 * must be the same. Meta resolves a template by name + language inside the
 * SENDER's WABA, so a mismatch is refused by Meta (132001) at best, and at worst
 * matches a same-named template with different content. Approval is per WABA
 * (docs/WHATSAPP-TEMPLATES-CENTRAL-APPROVAL-AUDIT-2026-12-13.md §5): an approval
 * on one clinic WABA never makes a template sendable from another.
 *
 * Mandatory: an unknown WABA on either side is a refusal, not a skip (G5).
 */
export const TEMPLATE_WABA_REFUSAL = {
  /** Template and sender are on different WABAs. */
  MISMATCH: 'WABA_MISMATCH',
  /** The template row carries no WABA (a legacy draft-era row): sync it first. */
  TEMPLATE_UNKNOWN: 'TEMPLATE_WABA_UNKNOWN',
  /** The sending account has no WABA on record: reconnect it. */
  SENDER_UNKNOWN: 'SENDER_WABA_UNKNOWN',
  /** The clinic has no usable number on the template's WABA. */
  NO_SENDER_ON_WABA: 'NO_ACCOUNT_ON_TEMPLATE_WABA',
} as const;

/**
 * The WABA a template lives on. A legacy row without `waba_id` falls back to
 * the WABA of the account it was created through, which is where Meta holds it.
 */
export function templateWabaId(
  template: Pick<WhatsappTemplate, 'waba_id'> & {
    whatsapp_account?: { waba_id?: string | null } | null;
  },
): string | undefined {
  return template.waba_id || template.whatsapp_account?.waba_id || undefined;
}

/** Throws a 422 with a stable `reason` unless the template may go out from `senderWabaId`. */
export function assertTemplateOnSenderWaba(
  template: Parameters<typeof templateWabaId>[0],
  senderWabaId: string | null | undefined,
): void {
  const templateWaba = templateWabaId(template);
  if (!templateWaba) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message:
        'This template is not linked to a WhatsApp Business Account yet. Sync your templates from Meta, then try again.',
      publicContext: { reason: TEMPLATE_WABA_REFUSAL.TEMPLATE_UNKNOWN },
    });
  }
  if (!senderWabaId) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message:
        'The sending WhatsApp number has no WhatsApp Business Account on record. Reconnect it, then try again.',
      publicContext: { reason: TEMPLATE_WABA_REFUSAL.SENDER_UNKNOWN },
    });
  }
  if (templateWaba !== senderWabaId) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message:
        'This template belongs to a different WhatsApp Business Account than the number you are sending from. ' +
        'Each WhatsApp Business Account needs its own approved copy.',
      publicContext: { reason: TEMPLATE_WABA_REFUSAL.MISMATCH },
    });
  }
}
