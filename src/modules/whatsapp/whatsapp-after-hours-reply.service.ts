import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Conversation } from '../../entities/Conversations/Conversation';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { ConversationExecutionService } from '../conversations/conversation-execution.service';
import { WhatsappAiHoursService } from './whatsapp-ai-hours.service';
import { WhatsappAiPolicyService } from './whatsapp-ai-policy.service';
import { WhatsappMessagingService } from './whatsapp-messaging.service';
import { WhatsappMessageRouter } from './routing/whatsapp-message.router';
import {
  AI_POLICY_REASON,
  AI_SCHEDULE_MODE,
  AiPolicySubject,
} from './whatsapp-ai-policy.constants';

/** Longest after-hours text a clinic may save (mirrors the DTO). */
export const AI_AFTER_HOURS_MESSAGE_MAX = 1000;

export interface AfterHoursReplyInput {
  /** The timeline thread — the reply is claimed on it, so none = no reply. */
  conversationId: string | null | undefined;
  /** The patient's WhatsApp id (digits). */
  to: string;
  /** The number the patient wrote to; the reply goes out from it when usable. */
  accountId?: string | null;
  subject: AiPolicySubject;
}

/**
 * Settings audit 2026-12-11 (T-02, owner decision D-1) — the clinic's optional
 * after-hours reply.
 *
 * When the clinic limits the AI to working hours (`ai_schedule_mode =
 * WORKING_HOURS`) and has written an after-hours text, a patient who writes
 * while the clinic is closed gets THAT text — never an AI answer — at most once
 * per conversation per closed period: not again until the clinic has been open
 * since the last one (`conversations.ai_after_hours_replied_at`).
 *
 * Only ever called for an `OUTSIDE_ALLOWED_HOURS` refusal, i.e. after every
 * stronger rule passed (entitlement, the clinic switch, patient exclusion, a
 * staff pause, a person owning the chat). Before sending it asks the policy
 * again and sends only if the schedule is STILL the one reason — a staff
 * takeover that landed meanwhile wins.
 *
 * Race- and retry-safe: the timestamp is claimed with a conditional UPDATE
 * before the send, so concurrent messages or a job retry send one reply; a
 * failed send releases the claim. Best-effort: never throws.
 */
@Injectable()
export class WhatsappAfterHoursReplyService {
  private readonly logger = new Logger(WhatsappAfterHoursReplyService.name);

  constructor(
    @InjectRepository(TenantSetting)
    private readonly tenantSettings: Repository<TenantSetting>,
    @InjectRepository(Conversation)
    private readonly conversations: Repository<Conversation>,
    private readonly hours: WhatsappAiHoursService,
    private readonly policy: WhatsappAiPolicyService,
    private readonly router: WhatsappMessageRouter,
    private readonly messaging: WhatsappMessagingService,
    private readonly conversationExecution: ConversationExecutionService,
  ) {}

  /** True when the after-hours text was sent. */
  async maybeReply(
    tenantId: string,
    input: AfterHoursReplyInput,
    now: Date = new Date(),
  ): Promise<boolean> {
    const conversationId = input.conversationId;
    if (!conversationId || !input.to) return false;
    try {
      const settings = await this.tenantSettings.findOne({
        where: { tenant: { id: tenantId } },
        select: {
          id: true,
          ai_schedule_mode: true,
          ai_after_hours_message: true,
        },
      });
      const text = settings?.ai_after_hours_message?.trim();
      if (
        !text ||
        settings?.ai_schedule_mode !== AI_SCHEDULE_MODE.WORKING_HOURS
      ) {
        return false;
      }

      const conversation = await this.conversations.findOne({
        where: { id: conversationId, tenant: { id: tenantId } },
        relations: { branch: true, whatsapp_account: { branch: true } },
        select: {
          id: true,
          ai_after_hours_replied_at: true,
          branch: { id: true },
          whatsapp_account: { id: true, branch: { id: true } },
        },
      });
      if (!conversation) return false;

      const previous = conversation.ai_after_hours_replied_at ?? null;
      if (previous) {
        const branchId =
          conversation.branch?.id ??
          conversation.whatsapp_account?.branch?.id ??
          null;
        // Same closed period as the last reply → stay quiet.
        if (
          (await this.hours.wasOpenBetween(
            tenantId,
            branchId,
            new Date(previous),
            now,
          )) !== true
        ) {
          return false;
        }
      }

      if (!(await this.claim(tenantId, conversationId, previous, now))) {
        return false; // another message (or a retry) already replied
      }

      const again = await this.policy.evaluate(
        tenantId,
        input.subject,
        'pre_send',
      );
      if (
        again.allowed ||
        again.reason !== AI_POLICY_REASON.OUTSIDE_ALLOWED_HOURS
      ) {
        await this.release(tenantId, conversationId, now, previous);
        return false;
      }

      const account = await this.resolveAccount(tenantId, input.accountId);
      const res = await this.messaging.sendSession({
        tenantId,
        accountId: account.id,
        phoneNumberId: account.phoneNumberId,
        mode: account.mode,
        to: input.to,
        text,
      });
      if (!res.success) {
        await this.release(tenantId, conversationId, now, previous);
        this.logger.warn(
          `after-hours reply not sent (tenant=${tenantId}, conversation=${conversationId}): ${res.error}`,
        );
        return false;
      }

      // Staff see what the patient was told, on the same thread.
      await this.conversationExecution
        .recordChannelMessageOnce(
          tenantId,
          conversationId,
          'BOT',
          text,
          undefined,
          {
            waMessageId: res.providerMessageId,
          },
        )
        .catch((err) =>
          this.logger.warn(
            `after-hours reply sent but not mirrored (tenant=${tenantId}): ${(err as Error)?.message}`,
          ),
        );
      return true;
    } catch (err) {
      this.logger.warn(
        `after-hours reply skipped (tenant=${tenantId}, conversation=${conversationId}): ${(err as Error)?.message}`,
      );
      return false;
    }
  }

  /** Conditional claim: only one caller moves the timestamp off `previous`. */
  private async claim(
    tenantId: string,
    conversationId: string,
    previous: Date | null,
    now: Date,
  ): Promise<boolean> {
    const qb = this.conversations
      .createQueryBuilder()
      .update(Conversation)
      .set({ ai_after_hours_replied_at: now })
      .where('id = :conversationId AND "tenantId" = :tenantId', {
        conversationId,
        tenantId,
      });
    if (previous) {
      qb.andWhere('ai_after_hours_replied_at = :previous', { previous });
    } else {
      qb.andWhere('ai_after_hours_replied_at IS NULL');
    }
    const res = await qb.execute();
    return (res.affected ?? 0) > 0;
  }

  /** Undo our own claim (only if nobody moved it since). */
  private async release(
    tenantId: string,
    conversationId: string,
    claimedAt: Date,
    previous: Date | null,
  ): Promise<void> {
    await this.conversations
      .createQueryBuilder()
      .update(Conversation)
      .set({ ai_after_hours_replied_at: previous })
      .where('id = :conversationId AND "tenantId" = :tenantId', {
        conversationId,
        tenantId,
      })
      .andWhere('ai_after_hours_replied_at = :claimedAt', { claimedAt })
      .execute()
      .catch(() => undefined);
  }

  private async resolveAccount(tenantId: string, accountId?: string | null) {
    if (accountId) {
      try {
        return await this.router.resolveForSend(tenantId, { accountId });
      } catch {
        // The receiving number cannot send — fall back to the clinic default.
      }
    }
    return this.router.resolveForSend(tenantId, {});
  }
}
