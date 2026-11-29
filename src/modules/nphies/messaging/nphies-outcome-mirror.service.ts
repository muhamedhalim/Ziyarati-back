import { Injectable, Logger } from '@nestjs/common';

import { ClaimService } from '../claims/claim.service';
import { CommunicationService } from '../communication/communication.service';
import { PaymentNoticeService } from '../payments/payment-notice.service';
import { NphiesLedgerService } from './nphies-ledger.service';
import { PollService } from './poll.service';

/** The response tag that says messages are waiting at NPHIES (V2.7 §6.3.7; the simulator emits `queued-messages`). */
export const QUEUED_MESSAGES_TAG = 'queued-messages';

/**
 * What a transmitted message means for the Phase 6 owners (spec 020, T143, T149, T152, T162). The outbound processor calls
 * this once after a SENT outcome, so it stays ONE constructor parameter there:
 *   - a status-check answer is read by content (claims);
 *   - a payment-notice acknowledgement acknowledges the notice (payments);
 *   - a communication acknowledgement closes it, as transport receipt only (communication);
 *   - a response tagged "queued messages" queues a `TAG_QUEUED_MESSAGES` poll run for that profile.
 * None of these ever fails the job: the ledger is already correct.
 */
@Injectable()
export class NphiesOutcomeMirrorService {
  private readonly logger = new Logger('NphiesOutcomeMirror');

  constructor(
    private readonly ledger: NphiesLedgerService,
    private readonly claims: ClaimService,
    private readonly notices: PaymentNoticeService,
    private readonly communications: CommunicationService,
    private readonly polls: PollService,
  ) {}

  async applyOutcomeForMessage(
    tenantId: string,
    messageId: string,
  ): Promise<void> {
    const message = await this.ledger.get(tenantId, messageId);
    if (!message || message.direction !== 'OUTBOUND') return;
    await this.claims.applyStatusOutcomeForMessage(tenantId, messageId);
    await this.notices.applyOutcomeForMessage(tenantId, messageId);
    await this.communications.applyOutcomeForMessage(tenantId, messageId);
    if (
      message.state === 'DELIVERED' &&
      message.responseCode === 'ok' &&
      message.eventCode !== 'poll-request' &&
      (await this.hasQueuedMessagesTag(tenantId, messageId))
    ) {
      const queued = await this.polls.enqueueTagTriggered(
        tenantId,
        message.providerProfileId,
      );
      this.logger.log(JSON.stringify({ messageId, tagTriggered: queued > 0 }));
    }
  }

  private async hasQueuedMessagesTag(
    tenantId: string,
    messageId: string,
  ): Promise<boolean> {
    const body = await this.ledger.loadResponseBytes(tenantId, messageId);
    if (!body || body.length > 5_000_000) return false;
    try {
      const doc = JSON.parse(body.toString('utf8'));
      return (Array.isArray(doc?.meta?.tag) ? doc.meta.tag : []).some(
        (t: { code?: unknown }) => t?.code === QUEUED_MESSAGES_TAG,
      );
    } catch {
      return false;
    }
  }
}
