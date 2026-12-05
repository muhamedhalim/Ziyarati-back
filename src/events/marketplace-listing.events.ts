/**
 * Spec 022 (T033) — clinic marketplace listing domain events. Bridged to the internal notification
 * catalog by `internal-notification.listener.ts` (the per-recipient inbox that replaced direct
 * `admin_notifications` writes; see `tenant.events.ts`). Neither carries anything but ids, the
 * clinic name and the decision wording the clinic is entitled to see.
 */
export const MARKETPLACE_LISTING_EVENT = {
  SUBMITTED: 'marketplace_listing.submitted',
  DECIDED: 'marketplace_listing.decided',
} as const;

/** A clinic submitted its listing for review. PLATFORM-scoped: the reviewers need to know. */
export class MarketplaceListingSubmittedEvent {
  static readonly eventName = MARKETPLACE_LISTING_EVENT.SUBMITTED;
  constructor(
    readonly tenantId: string,
    readonly clinicName: string,
    /** The clinic user who submitted — excluded from recipients. */
    readonly actorUserId: string | null,
    /** The event row's id — one notification per submission. */
    readonly eventId: string,
  ) {}
}

export type MarketplaceListingDecision =
  | 'APPROVED'
  | 'REJECTED'
  | 'CHANGES_REQUESTED'
  | 'SUSPENDED'
  | 'REINSTATED';

/** A super admin decided on a clinic's listing. TENANT-scoped: the clinic is told. */
export class MarketplaceListingDecidedEvent {
  static readonly eventName = MARKETPLACE_LISTING_EVENT.DECIDED;
  constructor(
    readonly tenantId: string,
    readonly decision: MarketplaceListingDecision,
    /** The reason / note written for the clinic, if any. */
    readonly reason: string | null,
    readonly actorUserId: string,
    readonly eventId: string,
  ) {}
}
