import type { MetaDebugTokenResult } from './meta-graph.client';

/**
 * Why a template sync failed, in terms a clinic can act on.
 *
 * Meta answers a WABA it will not show us with ONE error for three different
 * situations — code 100 / subcode 33: "Object with ID … does not exist, cannot
 * be loaded due to missing permissions, or does not support this operation".
 * Surfacing that sentence (or a bare 422) leaves the clinic guessing, so the
 * sync asks Meta's `debug_token` about the stored token and narrows it down.
 */
export type TemplateSyncFailureReason =
  /** Token expired, revoked, or no longer valid for our app (code 190 / is_valid=false). */
  | 'TOKEN_INVALID'
  /** Token is valid but lacks `whatsapp_business_management`. */
  | 'MISSING_PERMISSION'
  /** Token is valid and permitted, but this WABA is not among the assets it was granted. */
  | 'WABA_NOT_SHARED'
  /** Meta will not show this WABA and the token check could not say why. */
  | 'WABA_NOT_ACCESSIBLE'
  /** Any other Meta refusal — Meta's own message is passed through. */
  | 'META_REJECTED';

export const TEMPLATES_PERMISSION = 'whatsapp_business_management';

/** Meta error codes that mean "you cannot see/use this object", not "bad request". */
const ACCESS_CODES = new Set([10, 200]);

export interface MetaErrorFacts {
  httpStatus?: number;
  metaCode?: number;
  metaSubcode?: number;
}

/** Code 190 (OAuthException: invalid/expired token) — no diagnosis needed. */
export function isInvalidTokenError(
  facts: MetaErrorFacts | undefined,
): boolean {
  return facts?.metaCode === 190;
}

/** The ambiguous "cannot see this WABA" family that `debug_token` can narrow down. */
export function isWabaAccessError(facts: MetaErrorFacts | undefined): boolean {
  if (!facts) return false;
  if (facts.metaCode === 100 && facts.metaSubcode === 33) return true;
  return facts.metaCode !== undefined && ACCESS_CODES.has(facts.metaCode);
}

/**
 * Narrows an access error with what `debug_token` says about the stored token.
 * `debug` is `null` when that check itself failed (then we cannot tell which of
 * the three it is, and say so rather than guess).
 */
export function classifyWabaAccessFailure(
  wabaId: string,
  debug: MetaDebugTokenResult | null,
  expectedAppId: string | undefined,
): TemplateSyncFailureReason {
  if (!debug) return 'WABA_NOT_ACCESSIBLE';
  if (!debug.isValid) return 'TOKEN_INVALID';
  if (expectedAppId && debug.appId && debug.appId !== expectedAppId)
    return 'TOKEN_INVALID';
  if (!debug.scopes.includes(TEMPLATES_PERMISSION)) return 'MISSING_PERMISSION';
  const grant = debug.granularScopes?.find(
    (g) => g.scope === TEMPLATES_PERMISSION,
  );
  if (grant?.targetIds && !grant.targetIds.includes(wabaId))
    return 'WABA_NOT_SHARED';
  return 'WABA_NOT_ACCESSIBLE';
}

/** Clinic-facing English message per reason (the frontend localises by `reason`). */
export const SYNC_FAILURE_MESSAGE: Record<TemplateSyncFailureReason, string> = {
  TOKEN_INVALID:
    'The WhatsApp connection is no longer authorized by Meta. Reconnect WhatsApp to resume template sync and sending.',
  MISSING_PERMISSION:
    'The WhatsApp connection is missing the "Manage WhatsApp Business" permission. Reconnect WhatsApp and approve all requested permissions.',
  WABA_NOT_SHARED:
    'This WhatsApp Business Account is no longer shared with ZiyaraTech. Reconnect WhatsApp and select this account again.',
  WABA_NOT_ACCESSIBLE:
    'Meta could not load this WhatsApp Business Account: it may have been removed, or access to it was withdrawn. Reconnect WhatsApp to restore access.',
  META_REJECTED: 'Meta rejected the template sync request.',
};
