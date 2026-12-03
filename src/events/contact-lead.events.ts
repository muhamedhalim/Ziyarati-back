/**
 * Public Contact Us domain event.
 *
 * `ContactLeadService` stores the enquiry and announces it here; it knows nothing about who gets
 * told. `InternalNotificationListener` maps it to the `CONTACT_LEAD_RECEIVED` catalog entry, which
 * decides the recipients (platform customer service + super admin) — the same split every other
 * domain uses (see `support-ticket.events.ts`).
 *
 * Emitted only AFTER the row is committed, so a listener never observes a lead that a rollback
 * would erase.
 */
export const CONTACT_LEAD_EVENT = {
  RECEIVED: 'contact_lead.received',
  HANDLED: 'contact_lead.handled',
} as const;

export class ContactLeadReceivedEvent {
  static readonly eventName = CONTACT_LEAD_EVENT.RECEIVED;
  constructor(
    readonly leadId: string,
    readonly fullName: string,
    readonly subject: string,
    readonly facilityName: string | null,
    readonly message: string,
  ) {}
}

/** A platform operator marked an enquiry handled. */
export class ContactLeadHandledEvent {
  static readonly eventName = CONTACT_LEAD_EVENT.HANDLED;
  constructor(
    readonly leadId: string,
    readonly actorUserId: string,
  ) {}
}
