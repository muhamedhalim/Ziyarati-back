import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CookieOptions, Request, Response } from 'express';

import { GuestSessionService } from '../guest-chat/guest-session.service';
import { readGuestTokenCookie } from '../guest-chat/guest-token.util';
import { PublicBookingContextService } from './public-booking-context.service';
import type { GuestPrincipal } from './public-booking-flow.service';

export const BOOKING_SESSION_COOKIE = 'booking_session_id';

/**
 * The anonymous booking session behind every step-by-step booking route: the `guest_token`
 * identity and the `booking_session_id` conversation that holds the selection.
 *
 * Moved verbatim out of `PublicBookingController` (spec 022, T041) so the verified-patient
 * confirm (`POST /patient/bookings/confirm`) books exactly the selection the visitor built in the
 * public flow, read through the same cookies and ownership checks. Behaviour is unchanged.
 */
@Injectable()
export class PublicBookingSessionService {
  constructor(
    private readonly guestSessions: GuestSessionService,
    private readonly bookingContext: PublicBookingContextService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Resolves (and, when needed, (re)writes) the two cookies every route
   * depends on: `guest_token` (identity, via `GuestSessionService` — the
   * same mechanism the chat widget uses) and `booking_session_id` (which
   * conversation row this booking's selections live on — nothing
   * server-side maps one to the other, so the client must carry it, exactly
   * like the AI chat widget already does for `aiConversationId`).
   */
  async resolve(
    req: Request,
    res: Response,
    opts: { adoptConversationId?: string; fresh?: boolean } = {},
  ): Promise<{ conversationId: string; principal: GuestPrincipal }> {
    const existingGuestToken = readGuestTokenCookie(req);
    const guestSession =
      await this.guestSessions.resolveSession(existingGuestToken);
    if (guestSession.isNew) {
      res.cookie('guest_token', guestSession.token, {
        ...this.cookieOptions(),
        maxAge: guestSession.maxAgeMs,
      });
    }

    const cookieConversationId = req.cookies?.[BOOKING_SESSION_COOKIE] as
      | string
      | undefined;
    // Which conversation to resume: a fresh start ignores everything; otherwise the chat
    // widget's own conversation wins when (and only when) this guest owns it; otherwise the
    // cookie's. `ensureConversation` re-checks ownership of whatever it is handed.
    let existingConversationId: string | undefined = cookieConversationId;
    if (opts.fresh) {
      existingConversationId = undefined;
    } else if (opts.adoptConversationId) {
      const adopted = await this.bookingContext.adoptOwnedConversation(
        guestSession.tenantId,
        guestSession.guestId,
        opts.adoptConversationId,
      );
      if (adopted) existingConversationId = adopted;
    }
    const conversationId = await this.bookingContext.ensureConversation(
      guestSession.tenantId,
      guestSession.guestId,
      existingConversationId,
    );
    if (conversationId !== cookieConversationId) {
      res.cookie(BOOKING_SESSION_COOKIE, conversationId, {
        ...this.cookieOptions(),
        maxAge: guestSession.maxAgeMs,
      });
    }

    const principal: GuestPrincipal = {
      id: guestSession.guestId,
      tenantId: guestSession.tenantId,
      roles: [],
      permissions: [],
      guest: true,
    };
    return { conversationId, principal };
  }

  /**
   * Contract C10 — `booking_session_id` is the other anonymous patient cookie
   * `PUBLIC_COOKIE_SAMESITE`/`PUBLIC_COOKIE_DOMAIN` scope independently from the
   * staff session cookies. Each defaults to the existing global
   * `COOKIE_SAMESITE`/`COOKIE_DOMAIN` value, so no current deployment changes
   * behaviour until the public-specific vars are explicitly set.
   */
  private cookieOptions(): CookieOptions {
    return {
      httpOnly: true,
      secure: this.config.get<string>('NODE_ENV') === 'production',
      sameSite: this.config.get<string>(
        'PUBLIC_COOKIE_SAMESITE',
        this.config.get<string>('COOKIE_SAMESITE', 'lax'),
      ) as CookieOptions['sameSite'],
      domain:
        this.config.get<string>('PUBLIC_COOKIE_DOMAIN') ||
        this.config.get<string>('COOKIE_DOMAIN') ||
        undefined,
      path: '/',
    };
  }
}
