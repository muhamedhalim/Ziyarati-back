import { CLINIC_LOGO_DOC_TYPE } from '../storage/storage.constants';

/** Object-key segment `StorageService.buildKey` derives from the logo docType. */
const LOGO_SEGMENT = CLINIC_LOGO_DOC_TYPE.replace(/-/g, '_');

/** True when `logo_url` holds a private storage key of ours (vs a legacy external URL / null). */
export function isStoredLogoKey(value: string | null | undefined): boolean {
  return (
    !!value &&
    !/^https?:\/\//i.test(value) &&
    value.includes(`/${LOGO_SEGMENT}/`)
  );
}

/** Cache-busting version = the object's random UUID filename; changes on every new upload. */
export function logoVersion(key: string): string {
  const file = key.split('/').pop() ?? '';
  return file.replace(/\.[a-z0-9]+$/i, '');
}

/**
 * Public representation of `tenants.logo_url`.
 *  - null/empty            → null (the UI shows a placeholder)
 *  - legacy external URL   → returned as-is
 *  - stored key            → the anonymous streaming proxy URL, versioned so a
 *                            replaced logo never serves from a stale cache.
 * The raw storage key is never returned from a public endpoint.
 */
export function publicClinicLogoUrl(
  clinicId: string,
  logoUrl: string | null | undefined,
): string | null {
  if (!logoUrl) return null;
  if (/^https?:\/\//i.test(logoUrl)) return logoUrl;
  if (!isStoredLogoKey(logoUrl)) return null;
  return `/api/v1/public/discovery/clinics/${clinicId}/logo?v=${logoVersion(logoUrl)}`;
}
