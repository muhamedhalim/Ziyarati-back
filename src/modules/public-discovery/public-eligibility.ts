/**
 * The clinic is NOT locked: it has operational platform access (subscription audit 2026-11-11, SUB-18).
 *
 * One SQL fragment for every anonymous query that offers a clinic to a patient - search, listings,
 * clinic pages, booking, the AI assistants. A clinic that is locked (trial ended, subscription lapsed)
 * must not be offered, because the patient could pick it and only then fail at confirmation.
 * Requires the caller to alias `tenants` as `t`. The table behind it is `public_discovery_locked`,
 * derived from the real access decision by `PublicDiscoveryAccessService` - never from rules
 * restated in SQL. A deny list: a clinic nobody has judged yet is offered (see the migration).
 */
export const CLINIC_HAS_PLATFORM_ACCESS = `NOT EXISTS (
     SELECT 1 FROM public_discovery_locked pdl WHERE pdl.tenant_id = t.id
   )`;

/**
 * Spec 022 (T031, contract `marketplace-listing.md` §Public gate) - is the listing approval gate on?
 * Read on every call (not captured at import) so the one env switch takes effect without a code
 * path of its own, and so a test can flip it. Joi defaults it to `false` (`env.validation.ts`).
 */
export function isListingApprovalEnforced(): boolean {
  return process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED === 'true';
}

/**
 * Spec 022 (T031) - the platform approved the clinic's marketplace listing.
 *
 * An ALLOW list, unlike `CLINIC_HAS_PLATFORM_ACCESS`: a clinic with no listing row (registered after
 * the grandfather migration) or any status other than APPROVED is not offered. Independent of the
 * tenant's own approval, its subscription and its booking toggle - every one of those must hold too.
 *
 * Renders `TRUE` while `MARKETPLACE_LISTING_APPROVAL_ENFORCED` is off, so every public query is
 * exactly today's. Requires the caller to alias `tenants` as `t` (or pass the alias). The invariant
 * spec `public-eligibility-invariant.spec.ts` fails when a marketplace query that checks
 * `public_booking_enabled` does not also call this.
 */
export function clinicIsMarketplaceApproved(alias = 't'): string {
  if (!isListingApprovalEnforced()) return 'TRUE';
  return `EXISTS (
     SELECT 1 FROM clinic_marketplace_listings cml
      WHERE cml.tenant_id = ${alias}.id AND cml.status = 'APPROVED'
   )`;
}
