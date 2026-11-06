import { Injectable } from '@nestjs/common';

import { HandoverRequestService } from '../ai/handover-request.service';
<<<<<<< HEAD
import { WhatsappMessagingService } from '../whatsapp/whatsapp-messaging.service';
import { WhatsappMessageRouter } from '../whatsapp/routing/whatsapp-message.router';
import { ConversationExecutionService } from '../conversations/conversation-execution.service';
=======
import { ConversationAiTakeoverService } from '../conversations/conversation-ai-takeover.service';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
import { Message } from '../../entities/Conversations/Message';
import { AgentWhatsappDispatcher } from './agent-whatsapp-dispatcher.service';

/**
 * Live Agent Handover — the one place an agent's reply is actually SENT.
 * Persistence (both the AI's own history and the unified timeline) stays in
 * `HandoverRequestService.sendAgentReply` (AiModule) — this service only adds
 * the cross-cutting concerns only the ai-realtime module can safely reach:
 * recording that a person has taken over, and dispatching the reply over
 * WhatsApp when the conversation originated there. The web widget / dashboard
 * realtime chat is notified by the gateway emitting `AI_EVENT.AGENT_MESSAGE`
 * to the conversation room — same channel-agnostic delivery model as the AI's
 * own replies (Requirement #14: one implementation, no per-channel
 * duplication).
 */
@Injectable()
export class HandoverChatService {
  constructor(
    private readonly handovers: HandoverRequestService,
<<<<<<< HEAD
    private readonly messaging: WhatsappMessagingService,
    private readonly router: WhatsappMessageRouter,
    private readonly conversationExecution: ConversationExecutionService,
=======
    private readonly dispatcher: AgentWhatsappDispatcher,
    private readonly takeover: ConversationAiTakeoverService,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  ) {}

  async sendAgentReply(
    tenantId: string,
    userId: string,
    aiConversationId: string,
    content: string,
  ): Promise<{
    message: Message;
    conversationId: string;
    dispatchedToWhatsapp: boolean;
  }> {
    const { message, conversation } = await this.handovers.sendAgentReply(
      tenantId,
      userId,
      aiConversationId,
      content,
    );

<<<<<<< HEAD
    let dispatchedToWhatsapp = false;
    const to =
      conversation.customer?.whatsapp_id || conversation.customer?.phone;
    if (conversation.whatsapp_account && to) {
      try {
        const account = await this.router.resolveForSend(tenantId, {
          accountId: conversation.whatsapp_account.id,
        });
        const res = await this.messaging.sendSession({
          tenantId,
          accountId: account.id ?? conversation.whatsapp_account.id,
          phoneNumberId: account.phoneNumberId,
          mode: account.mode,
          to,
          text: content,
        });
        dispatchedToWhatsapp = res.success;
        if (res.success && res.providerMessageId) {
          // FND-023 — lets a later delivery/read webhook (matched by wamid)
          // find its way back to this reply on the unified timeline.
          await this.conversationExecution
            .recordProviderMessageId(
              tenantId,
              message.id,
              res.providerMessageId,
            )
            .catch((e) =>
              this.logger.warn(
                `could not record provider message id: ${(e as Error)?.message}`,
              ),
            );
        }
        if (!res.success)
          this.logger.warn(`agent reply WhatsApp send failed: ${res.error}`);
      } catch (err) {
        this.logger.warn(
          `agent reply WhatsApp dispatch failed: ${(err as Error)?.message}`,
        );
      }
    }
=======
    // Before delivery, so an AI turn already in flight sees it at its pre-send
    // check. While the conversation is handed over the AI is silent anyway; this
    // is what keeps it silent for the clinic's window once it is returned.
    await this.takeover.stampStaffReply(tenantId, conversation.id);

    const dispatchedToWhatsapp = await this.dispatcher.dispatch(
      tenantId,
      conversation,
      message.id,
      content,
    );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

    return { message, conversationId: conversation.id, dispatchedToWhatsapp };
  }
}
