import { AppError, ErrorCode } from '../../common/errors';

/**
 * The clinic is NOT locked: it has operational platform access (subscription audit 2026-11-11, SUB-18).
 *
 * WHERE IT APPLIES (owner decision 2026-12-09, "visible, booking off"). A locked clinic (trial ended,
 * subscription lapsed or suspended, never subscribed) stays VISIBLE to patients: its page, the
 * listings and the patient-facing assistant's context keep working, so a visitor on that clinic's
 * page can always ask the assistant about it. What the lock refuses is an online BOOKING: this
 * fragment belongs on the booking pipeline only (branch -> services -> availability -> hold ->
 * confirm) and on clinic-operated follow-ups (a handover to the clinic's inbox). Before that
 * decision it was applied to every public query, which erased a locked clinic from the whole
 * patient journey - its page 404'd and the assistant on it ran with no clinic context at all.
 *
 * A visibility query that deliberately does NOT apply it says so with {@link VISIBLE_WHILE_LOCKED},
 * so the static guards can tell an intended omission from a forgotten one.
 *
 * Requires the caller to alias `tenants` as `t`. The table behind it is `public_discovery_locked`,
 * derived from the real access decision by `PublicDiscoveryAccessService` - never from rules
 * restated in SQL. A deny list: a clinic nobody has judged yet is offered (see the migration).
 */
export const CLINIC_HAS_PLATFORM_ACCESS = `NOT EXISTS (
     SELECT 1 FROM public_discovery_locked pdl WHERE pdl.tenant_id = t.id
   )`;

/**
 * Marks a patient-facing VISIBILITY query (page, listing, assistant context) that intentionally
 * shows a clinic whatever its platform access — see {@link CLINIC_HAS_PLATFORM_ACCESS} for why.
 * Renders `TRUE`; it exists so the omission of the booking lock is explicit and checkable.
 */
export const VISIBLE_WHILE_LOCKED = `TRUE /* visible while locked: SUB-18 applies to booking only */`;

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

/**
 * THE "is this clinic offered to the public?" predicate (audit S-07, task 2.5): approved, active,
 * not deleted, public booking switched on, listing approved — plus the booking lock when `lock` is
 * `'bookable'` ({@link CLINIC_HAS_PLATFORM_ACCESS}), or the explicit {@link VISIBLE_WHILE_LOCKED}
 * marker when it is `'visible'`. Before this, five queries in three modules restated it by hand.
 *
 * Requires the caller to alias `tenants` as `t` and LEFT JOIN `tenant_settings` as `ts`. A missing
 * settings row means public booking is OFF.
 */
export function eligibleClinicSql(opts: { lock: 'visible' | 'bookable' }): string {
  return `t.approval_status = 'APPROVED'
   AND t.is_active = true
   AND t.deleted_at IS NULL
   AND COALESCE(ts.public_booking_enabled, false) = true
   AND ${opts.lock === 'bookable' ? CLINIC_HAS_PLATFORM_ACCESS : VISIBLE_WHILE_LOCKED}
   AND ${clinicIsMarketplaceApproved()}`;
}

/**
 * Refusal for a clinic that is VISIBLE on ZiyaraBooking but cannot take an online booking right now
 * (see {@link CLINIC_HAS_PLATFORM_ACCESS}). Raised only by the booking pipeline. Names no billing state.
 */
export const onlineBookingUnavailable = (): AppError =>
  new AppError(ErrorCode.ONLINE_BOOKING_UNAVAILABLE);
