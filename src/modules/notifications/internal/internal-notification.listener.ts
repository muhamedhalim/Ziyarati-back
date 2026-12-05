import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import {
  SUPPORT_TICKET_EVENT,
  TICKET_ACTOR_SIDE,
  type SupportTicketCreatedEvent,
  type SupportTicketRepliedEvent,
  type SupportTicketReopenedEvent,
  type SupportTicketStatusChangedEvent,
} from '../../../events/support-ticket.events';

import {
  CONTACT_LEAD_EVENT,
  type ContactLeadHandledEvent,
  type ContactLeadReceivedEvent,
} from '../../../events/contact-lead.events';

import {
  TENANT_EVENT,
  type TenantVerificationSubmittedEvent,
} from '../../../events/tenant.events';

import {
  MARKETPLACE_LISTING_EVENT,
  type MarketplaceListingDecidedEvent,
  type MarketplaceListingDecision,
  type MarketplaceListingSubmittedEvent,
} from '../../../events/marketplace-listing.events';

import {
  HANDOVER_EVENT,
  type HandoverRequestedEvent,
} from '../../../events/handover.events';

import { InternalNotificationService } from './internal-notification.service';
import { InternalNotificationReadService } from './internal-notification-read.service';
import { preview, type NotificationKey } from './notification-catalog';

/** Spec 022 — one catalog key per listing decision (named here so every key stays greppable). */
const LISTING_DECISION_KEY: Record<
  MarketplaceListingDecision,
  NotificationKey
> = {
  APPROVED: 'MARKETPLACE_LISTING_APPROVED',
  REJECTED: 'MARKETPLACE_LISTING_REJECTED',
  CHANGES_REQUESTED: 'MARKETPLACE_LISTING_CHANGES_REQUESTED',
  SUSPENDED: 'MARKETPLACE_LISTING_SUSPENDED',
  REINSTATED: 'MARKETPLACE_LISTING_REINSTATED',
};

/**
 * Bridges domain events to the INTERNAL notification catalog.
 *
 * Sibling to `NotificationEventListener`, which does the same job for the
 * OUTBOUND patient pipeline. Two listeners rather than one because they answer
 * two different questions — "what should we message the patient?" versus "who
 * on the staff needs to know?" — and because the outbound one is driven by
 * tenant-authored `notification_rules` while this one is driven by the code
 * catalog.
 *
 * ── RESPONSIBILITIES, AND ONLY THESE ────────────────────────────────────────
 *   1. Receive a typed domain event.
 *   2. Choose the catalog key (the one place a routing decision belongs).
 *   3. Shape the event into an emit context.
 * It resolves no recipients, renders no text, writes no rows, and imports
 * nothing from the domains it listens to beyond their event classes.
 *
 * ── WHY ONE `@OnEvent` PER EVENT ────────────────────────────────────────────
 * `EventEmitterModule.forRoot({ wildcard: false })` — a `@OnEvent('**')`
 * handler would silently never fire. Explicit handlers are also what make the
 * complete list of notification-producing events greppable in one file.
 *
 * ── ERROR HANDLING ──────────────────────────────────────────────────────────
 * None here, deliberately: `InternalNotificationService.emit` already catches
 * everything and returns a result rather than throwing. A second try/catch
 * would only obscure that guarantee.
 */
@Injectable()
export class InternalNotificationListener {
  constructor(
    private readonly notifications: InternalNotificationService,
    private readonly inbox: InternalNotificationReadService,
  ) {}

  // ───────────────────────────── Public contact form ──────────────────────── //

  @OnEvent(CONTACT_LEAD_EVENT.RECEIVED)
  async onContactLeadReceived(event: ContactLeadReceivedEvent): Promise<void> {
    await this.notifications.emit('CONTACT_LEAD_RECEIVED', {
      // PLATFORM scope: a prospect belongs to no clinic.
      tenantId: null,
      actorUserId: null,
      variables: {
        senderName: event.fullName,
        subject: event.subject,
        preview: preview(event.message),
      },
      refs: { leadId: event.leadId },
    });
  }

  /** Handling an enquiry reads it for the person who handled it; read state stays per user. */
  @OnEvent(CONTACT_LEAD_EVENT.HANDLED)
  async onContactLeadHandled(event: ContactLeadHandledEvent): Promise<void> {
    await this.inbox.markEntityRead(
      event.actorUserId,
      'ContactLead',
      event.leadId,
    );
  }

  // ───────────────────────────── Support tickets ──────────────────────────── //

  @OnEvent(SUPPORT_TICKET_EVENT.CREATED)
  async onTicketCreated(event: SupportTicketCreatedEvent): Promise<void> {
    await this.notifications.emit('SUPPORT_TICKET_OPENED', {
      // A PLATFORM-scope notification: the clinic already knows it opened a
      // ticket. `tenantId` is still passed so the row records which clinic it
      // concerns; the resolver ignores it for platform scope.
      tenantId: event.tenantId,
      actorUserId: event.actorUserId,
      variables: {
        ticketNumber: event.ticketNumber,
        subject: event.subject,
        priority: event.priority,
        clinicName: event.clinicName,
      },
      refs: { ticketId: event.ticketId },
    });
  }

  /**
   * The reported bug, and its mirror image.
   *
   * One event, two destinations: a platform reply notifies the clinic, a clinic
   * reply notifies platform support. Whoever wrote it is never notified of
   * their own reply — `emit` excludes the actor by default.
   */
  @OnEvent(SUPPORT_TICKET_EVENT.REPLIED)
  async onTicketReplied(event: SupportTicketRepliedEvent): Promise<void> {
    const fromPlatform = event.actorSide === TICKET_ACTOR_SIDE.PLATFORM;

    await this.notifications.emit(
      fromPlatform ? 'SUPPORT_TICKET_REPLIED' : 'SUPPORT_TICKET_CUSTOMER_REPLIED',
      {
        tenantId: event.tenantId,
        actorUserId: event.actorUserId,
        variables: {
          ticketNumber: event.ticketNumber,
          subject: event.subject,
          clinicName: event.clinicName,
          responderName: event.actorName,
          // Truncated at the boundary: the stored row keeps a short preview,
          // never the full reply body.
          preview: preview(event.note),
        },
        refs: { ticketId: event.ticketId, eventId: event.eventId },
      },
    );
  }

  /**
   * Only a PLATFORM-driven status change notifies the clinic.
   *
   * A clinic closing its own ticket, or reopening it, is that clinic's own
   * action — it needs no notification back to itself, and the reopen case has
   * its own event aimed at the platform instead.
   */
  @OnEvent(SUPPORT_TICKET_EVENT.STATUS_CHANGED)
  async onTicketStatusChanged(
    event: SupportTicketStatusChangedEvent,
  ): Promise<void> {
    if (event.actorSide !== TICKET_ACTOR_SIDE.PLATFORM) return;

    await this.notifications.emit('SUPPORT_TICKET_STATUS_CHANGED', {
      tenantId: event.tenantId,
      actorUserId: event.actorUserId,
      variables: {
        ticketNumber: event.ticketNumber,
        subject: event.subject,
        fromStatus: event.fromStatus,
        toStatus: event.toStatus,
      },
      refs: { ticketId: event.ticketId, eventId: event.eventId },
    });
  }

  @OnEvent(SUPPORT_TICKET_EVENT.REOPENED)
  async onTicketReopened(event: SupportTicketReopenedEvent): Promise<void> {
    await this.notifications.emit('SUPPORT_TICKET_REOPENED', {
      tenantId: event.tenantId,
      actorUserId: event.actorUserId,
      variables: {
        ticketNumber: event.ticketNumber,
        subject: event.subject,
        clinicName: event.clinicName,
      },
      refs: { ticketId: event.ticketId, eventId: event.eventId },
    });
  }

  // ─────────────────────────── Tenant lifecycle ───────────────────────────── //

  /**
   * Replaces the direct `admin_notifications` write that used to live inside
   * `TenantVerificationService`. Same audience, same deep link — but now one
   * row per administrator, so read state is per-person rather than global.
   */
  @OnEvent(TENANT_EVENT.VERIFICATION_SUBMITTED)
  async onVerificationSubmitted(
    event: TenantVerificationSubmittedEvent,
  ): Promise<void> {
    await this.notifications.emit('VERIFICATION_SUBMITTED', {
      tenantId: event.tenantId,
      actorUserId: event.actorUserId,
      variables: { clinicName: event.clinicName },
    });
  }

  // ───────────────────── Marketplace listing (spec 022) ───────────────────── //

  @OnEvent(MARKETPLACE_LISTING_EVENT.SUBMITTED)
  async onListingSubmitted(
    event: MarketplaceListingSubmittedEvent,
  ): Promise<void> {
    await this.notifications.emit('MARKETPLACE_LISTING_SUBMITTED', {
      tenantId: event.tenantId,
      actorUserId: event.actorUserId,
      variables: { clinicName: event.clinicName },
      refs: { eventId: event.eventId },
    });
  }

  /** The reason is admin-written text for the clinic; previewed like any free text. */
  @OnEvent(MARKETPLACE_LISTING_EVENT.DECIDED)
  async onListingDecided(event: MarketplaceListingDecidedEvent): Promise<void> {
    await this.notifications.emit(LISTING_DECISION_KEY[event.decision], {
      tenantId: event.tenantId,
      actorUserId: event.actorUserId,
      variables: { reason: preview(event.reason) },
      refs: { eventId: event.eventId },
    });
  }

  // ───────────────────────── Live Agent Handover ──────────────────────────── //

  /**
   * The ONE place either handover trigger (the patient asking for a human, or
   * the assistant's promised-contact safety net — see
   * `AiOrchestratorService.maybeEscalateOnPromisedContact`) reaches the
   * internal inbox: both go through `HandoverRequestService.create()`, which
   * emits this same event regardless of which trigger fired.
   *
   * `event.reason` is free text a caller supplied (the patient's own words,
   * or the safety net's fixed sentence) — truncated to a single-line preview
   * before it is stored, same treatment `SUPPORT_TICKET_REPLIED` gives a
   * ticket reply. No customer name or message content is read or stored here.
   */
  @OnEvent(HANDOVER_EVENT.REQUESTED)
  async onHandoverRequested(event: HandoverRequestedEvent): Promise<void> {
    await this.notifications.emit('HANDOVER_REQUESTED', {
      tenantId: event.tenantId,
      variables: { reason: preview(event.reason) },
      refs: { handoverId: event.handoverId, conversationId: event.conversationId },
    });
  }
}
