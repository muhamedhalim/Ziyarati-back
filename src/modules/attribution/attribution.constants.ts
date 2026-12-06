/** Spec 022 (T075, contracts/attribution.md). */
export const ATTRIBUTION_COOKIE = 'zb_attr';
/** Last non-direct touch counts for 30 days. */
export const ATTRIBUTION_WINDOW_MS = 30 * 86_400_000;
export const LINK_CODE_RE = /^[A-Za-z0-9]{10}$/;
export const UTM_SHORT_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const UTM_LONG_RE = /^[A-Za-z0-9._-]{1,100}$/;
/** A relative marketplace path: one leading slash, no query, fragment, scheme, host or `..`. */
export const LANDING_PATH_RE = /^\/(?!\/)[A-Za-z0-9\-._~/%]{0,299}$/;
export const BASE62 =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const DEFAULT_MARKETPLACE_URL = 'https://book.ziyaratech.com';

export function isLandingPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 300 &&
    LANDING_PATH_RE.test(value) &&
    !value.includes('..')
  );
}
