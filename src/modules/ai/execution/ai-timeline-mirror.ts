import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Repository } from 'typeorm';

import { AiConversation } from '../../../entities/AI Agent/AiConversation';
import { AiMessage } from '../../../entities/AI Agent/AiMessage';
import { Message } from '../../../entities/Conversations/Message';
import { Tenant } from '../../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../../common/errors';

import { ConversationExecutionService } from '../../conversations/conversation-execution.service';
import { AI_MESSAGE_ROLE } from '../ai.constants';
import { HandoverCustomerRepliedEvent } from '../../../events/handover.events';

/**
 * Keeps the inbox timeline (`messages`) in step with the AI session
 * (`ai_messages`): mirrors AI turns, records staff replies and messages that
 * arrive while a conversation is handed over.
 *
 * Part of `AiExecutionService`, moved out verbatim (audit P-01): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AiTimelineMirror {
  constructor(
    private readonly aiConversations: Repository<AiConversation>,
    private readonly messages: Repository<AiMessage>,
    private readonly timeline: ConversationExecutionService,
    private readonly emitter: EventEmitter2,
    private readonly logger: Logger,
    /**
     * Counts a message that never reached the inbox (audit S-13). The mirror
     * is best effort, so a failure here is the ONLY way an AI message goes
     * missing from `messages`: the counter is the reconciliation signal
     * (`ai_timeline_mirror_failures_total`), alertable on any increase.
     */
    private readonly onMirrorFailure: (
      sender: 'CUSTOMER' | 'BOT',
    ) => void = () => undefined,
  ) {}

  /**
   * Best-effort mirror of an AI turn into the unified Conversation/Message
   * timeline (sender_type CUSTOMER or BOT). `ai_messages` remains the AI engine's
   * own store; the `messages` mirror is what agents / inbox / search / analytics
   * read. A mirror failure must NOT break the AI turn (the bot stays available),
   * so it is logged rather than thrown.
   */
  /**
   * Returns the mirrored Message row (FND-023) — callers on the OUTBOUND/BOT
   * side use its id to later attach the provider message id once the actual
   * WhatsApp send completes (see `mirroredMessageId` on `streamMessage`'s
   * response), which is what lets a delivery/read webhook find its way back
   * to this reply. `null` on failure (mirroring is best-effort; a timeline
   * write must never fail the AI turn itself).
   */
  async mirrorToTimeline(
    tenantId: string,
    conversationId: string,
    senderType: 'CUSTOMER' | 'BOT',
    content: string,
    origin?: { waMessageId?: string; messageType?: string },
  ): Promise<Message | null> {
    try {
      return await this.timeline.recordChannelMessage(
        tenantId,
        conversationId,
        senderType,
        content,
        undefined,
        origin,
      );
    } catch (err) {
      this.onMirrorFailure(senderType);
      // `error`, not `warn`: the inbox now lacks a message the patient or the
      // AI sent, which staff will not see. The marker makes it searchable.
      this.logger.error(
        `[ai-mirror] timeline mirror (${senderType}) failed for conversation ${conversationId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  /**
   * A person answered the patient directly from the inbox, on a conversation the
   * AI has been serving. Adds their message to that AI session's own history
   * (role `assistant`, attributed to the person via `agent_user_id`, exactly as a
   * handover reply is), so that when the AI answers again it knows what the
   * clinic already said instead of repeating or contradicting it.
   *
   * The timeline already holds the message (the caller saved it); this writes
   * only the AI-side history. Returns false — and writes nothing — when the
   * conversation has no AI session. Tenant-scoped.
   */
  async recordStaffMessage(
    tenantId: string,
    conversationId: string,
    userId: string,
    content: string,
  ): Promise<boolean> {
    const aiConv = await this.aiConversations.findOne({
      where: { conversation: { id: conversationId }, tenant: { id: tenantId } },
      order: { created_at: 'DESC' },
      // `created_at` must be selected too: TypeORM sorts a relation-filtered
      // lookup through a DISTINCT subquery and fails on an unselected sort column.
      select: { id: true, created_at: true },
    });
    if (!aiConv) return false;
    await this.messages.save(
      this.messages.create({
        ai_conversation_id: aiConv.id,
        tenant: { id: tenantId } as Tenant,
        role: AI_MESSAGE_ROLE.ASSISTANT,
        content,
        tokens_used: 0,
        agent_user_id: userId,
      }),
    );
    return true;
  }

  /**
   * Live Agent Handover: persist an inbound customer message WITHOUT calling the
   * model. Used by `AiOrchestratorService` when a conversation is HANDED_OVER —
   * the customer's message must still land in the AI's own history (so nothing
   * is lost when the conversation is returned to AI) and in the unified
   * Conversation/Message timeline (so the assigned agent sees it), but the AI
   * must not answer. Reuses the exact same persistence + mirror helpers as a
   * normal turn — no parallel storage path.
   */
  async recordInboundWhileHandedOver(
    tenantId: string,
    aiConversationId: string,
    content: string,
    /**
     * Provider facts (WhatsApp `wamid`) when the message arrived over a channel
     * bridge. The bridge has already stored the message on the timeline under
     * that `wamid`, so passing it makes the mirror below a no-op instead of a
     * second copy of the same patient message.
     */
    origin?: { waMessageId?: string; messageType?: string },
  ): Promise<{ handedOver: true }> {
    const aiConv = await this.aiConversations.findOne({
      where: { id: aiConversationId, tenant: { id: tenantId } },
      relations: { conversation: { assigned_to: true, tenant: true } },
    });
    if (!aiConv) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'AI conversation not found',
      });
    }

    await this.messages.save(
      this.messages.create({
        ai_conversation_id: aiConversationId,
        tenant: { id: tenantId } as Tenant,
        role: AI_MESSAGE_ROLE.USER,
        content,
        tokens_used: 0,
      }),
    );

    const linkedConversationId = aiConv.conversation?.id;
    if (linkedConversationId) {
      // The timeline and the notification belong to the tenant that OWNS the
      // linked conversation. That is `tenantId` for every channel except a web
      // guest handed over to a clinic (F-07): the guest's AI conversation is in
      // the discovery tenant, the conversation the clinic's staff are working in
      // is the clinic's, and writing to it under the guest's tenant would be
      // refused.
      const timelineTenantId = aiConv.conversation?.tenant?.id ?? tenantId;
      await this.mirrorToTimeline(
        timelineTenantId,
        linkedConversationId,
        'CUSTOMER',
        content,
        origin,
      );
      // Requirement #10 (notifications): let the assigned agent's channels
      // (WhatsApp/email, per their NotificationRule) know the customer
      // replied — the realtime WS push only reaches an already-online agent.
      this.emitter.emit(
        HandoverCustomerRepliedEvent.eventName,
        new HandoverCustomerRepliedEvent(
          timelineTenantId,
          linkedConversationId,
          aiConversationId,
          aiConv.conversation?.assigned_to?.id,
        ),
      );
    }

    return { handedOver: true };
  }
}
