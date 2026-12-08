/**
 * Platform-owned SYSTEM tenants — rows in `tenants` that are not clinics.
 *
 * Kept in `common/` (not in the module that creates the row) because two
 * unrelated domains must agree on it: `GuestSessionService` creates the row and
 * mints guest tokens into it, and `AccessControlService` must recognise it so a
 * clinic's billing rules are never applied to it.
 */

/**
 * Slug of the singleton "Guest Discovery" tenant that hosts the patient-facing
 * ZiyaraBooking assistant (every anonymous visitor's AI conversation).
 *
 * Can never collide with a clinic: clinic slugs are validated as lowercase
 * alphanumeric-with-dashes (`CreateTenantDto`), so no clinic can register a slug
 * containing `_`, and `tenants.slug` is unique besides.
 */
export const GUEST_DISCOVERY_TENANT_SLUG = '__guest_discovery__';

/** True for the slug of a platform system tenant (never a clinic). */
export function isSystemTenantSlug(slug: string | null | undefined): boolean {
  return slug === GUEST_DISCOVERY_TENANT_SLUG;
}
