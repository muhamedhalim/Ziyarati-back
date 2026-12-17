import { Injectable, Logger } from '@nestjs/common';

import { normalizePersonName } from '../../common/utils/person-name.util';
import type { AiSession } from '../ai-orchestrator/ai-channel.constants';
import { ConversationSessionService } from '../ai-orchestrator/conversation-session.service';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { PatientAuthService } from '../patient-auth/patient-auth.service';
import { PatientLinkingService } from '../patient-auth/patient-linking.service';
import { PatientTokenService } from '../patient-auth/patient-token.service';

/** The signed-in ZiyaraBooking account behind a website chat. */
export interface ChatPatient {
  id: string;
  /** OTP-verified, E.164. */
  phone: string;
  fullName: string | null;
  email: string | null;
}

/**
 * Who is signed in while they talk to the website assistant.
 *
 * The chat socket is a guest one and never carries the patient's session (that
 * cookie belongs to the marketplace host), so the signed-in browser ties its own
 * chat to its account once, over the authenticated API ({@link bind}). Only the
 * account id and the sign-in's id are kept on the conversation: the mobile
 * number is read from the account when a booking is made, so it is never asked
 * for, never typed, never shown to the model and never stale.
 *
 * The tie lasts as long as the sign-in. After a sign-out (or once the account is
 * closed) {@link resolve} answers `undefined` and the chat is anonymous again.
 */
@Injectable()
export class ChatPatientService {
  private readonly logger = new Logger(ChatPatientService.name);

  constructor(
    private readonly accounts: PatientAuthService,
    private readonly tokens: PatientTokenService,
    private readonly linking: PatientLinkingService,
    private readonly sessions: ConversationSessionService,
  ) {}

  /** `conversationId` must already be proven to belong to this browser's guest. */
  async bind(
    conversationTenantId: string,
    conversationId: string,
    me: PatientPrincipal,
  ): Promise<void> {
    await this.sessions.patch(conversationTenantId, conversationId, {
      signedInPatient: { patientId: me.id, sid: me.sid },
    });
  }

  async resolve(session: AiSession): Promise<ChatPatient | undefined> {
    const tie = session.signedInPatient;
    if (!tie?.patientId || !tie.sid) return undefined;
    if (!(await this.tokens.isSessionLive(tie.patientId, tie.sid))) {
      return undefined;
    }
    return (await this.accounts.verifiedAccount(tie.patientId)) ?? undefined;
  }

  /**
   * Shows the new booking in the account. Call it only when the clinic record
   * carries the account's verified number. Booked under the account's own name →
   * their own record; under any other name (a child, a parent) the household rule
   * of `linkByPhone` decides. Best effort: the booking already exists, and the
   * next sign-in links by phone anyway.
   */
  async linkBooking(
    patient: ChatPatient,
    booked: { tenantId: string; customerId: string; fullName: string },
  ): Promise<void> {
    try {
      const own = normalizePersonName(patient.fullName);
      if (own && own === normalizePersonName(booked.fullName)) {
        await this.linking.linkSelfBooking({
          patientId: patient.id,
          tenantId: booked.tenantId,
          customerId: booked.customerId,
        });
      } else {
        await this.linking.linkByPhone({
          id: patient.id,
          phone_e164: patient.phone,
          full_name: patient.fullName,
        });
      }
    } catch (err) {
      this.logger.warn(
        `booked from the chat, but the clinic record was not linked to the account (${err instanceof Error ? err.name : 'unknown'})`,
      );
    }
  }
}
