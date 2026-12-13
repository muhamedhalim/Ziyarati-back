import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Message } from '../../entities/Conversations/Message';

/** Meta's customer service window: free-form messages only within 24 h of the user's last message. */
export const WHATSAPP_SERVICE_WINDOW_HOURS = 24;

/**
 * Answers "may this clinic number send FREE-FORM text to this patient now?"
 *
 * Meta delivers a non-template message only inside the customer service window:
 * 24 hours from the patient's last message TO THAT business number. Outside it,
 * only an approved template may be sent (Meta refuses with 131047). Read from
 * the unified timeline: an inbound WhatsApp message is stored as a `messages`
 * row with `sender_type = 'CUSTOMER'` on the conversation keyed by
 * (tenant, customer, WhatsApp account) — see
 * ConversationExecutionService.findOrCreateForWhatsapp.
 *
 * The window runs from the patient's SEND time (`provider_sent_at`, Meta's
 * signed message timestamp), not from when the row was written: a webhook
 * Meta redelivers late (it retries for up to 7 days) or a Coexistence backlog
 * would otherwise reopen a window Meta has already closed. Rows written before
 * that column existed fall back to `created_at`.
 *
 * Unknown means CLOSED: a recipient with no stored inbound message (a staff
 * member, a patient who never wrote) gets no free text.
 *
 * Time zones: the comparison runs in SQL against `now()`. `provider_sent_at`
 * is `timestamptz` (absolute). `created_at` is a legacy `timestamp` without
 * zone written by the column default `now()` in the session zone, and is read
 * back in the same session zone, so the two agree whatever that zone is
 * (proved against a real database in whatsapp-service-window.db.spec.ts).
 */
@Injectable()
export class WhatsappServiceWindowService {
  constructor(
    @InjectRepository(Message)
    private readonly messages: Repository<Message>,
  ) {}

  async isOpen(
    tenantId: string,
    whatsappAccountId: string,
    customerId: string | undefined,
  ): Promise<boolean> {
    if (!customerId) return false;
    const rows: Array<{ open: boolean }> = await this.messages.query(
      `SELECT EXISTS (
         SELECT 1
           FROM "messages" m
           JOIN "conversations" c ON c."id" = m."conversationId"
          WHERE m."tenantId" = $1
            AND c."tenantId" = $1
            AND c."whatsappAccountId" = $2
            AND c."customerId" = $3
            AND m."sender_type" = 'CUSTOMER'
            -- Index-friendly pre-filter; implied by the exact test below.
            AND m."created_at" > now() - make_interval(hours => $4::int)
            -- Exact: from the patient's SEND time when Meta gave one, never
            -- later than when it was stored (LEAST ignores a NULL).
            AND LEAST(m."provider_sent_at", m."created_at"::timestamptz)
                  > now() - make_interval(hours => $4::int)
       ) AS "open"`,
      [tenantId, whatsappAccountId, customerId, WHATSAPP_SERVICE_WINDOW_HOURS],
    );
    return rows[0]?.open === true;
  }
}
