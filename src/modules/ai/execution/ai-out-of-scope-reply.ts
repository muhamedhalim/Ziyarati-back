import { Repository } from 'typeorm';

import { AiMessage } from '../../../entities/AI Agent/AiMessage';
import { Tenant } from '../../../entities/SaaS-Core/Tenant';

import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { AiMetricsService } from '../ai-metrics.service';
import { AI_MESSAGE_ROLE } from '../ai.constants';
import { AiFeature } from './ai-execution.constants';
import { ProcessingDescriptor } from './ai-processing-policy.service';
import { scopeRefusal, type ScopeCategory } from '../guardrails/scope-guard';
import { AiRequestExecutionService } from '../idempotency/ai-request-execution.service';
import {
  type OutOfScopeResponse,
  type AiExecutionTransport,
} from './ai-turn-contracts';
import { AiTurnAccounting } from './ai-turn-accounting';
import { AiTimelineMirror } from './ai-timeline-mirror';
import { AiTurnGuards } from './ai-turn-guards';
import { AiTurnContext } from './ai-turn-context';

/**
 * Answers a message the scope guard blocked, without calling the model.
 *
 * Part of `AiExecutionService`, moved out verbatim (audit P-01): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AiOutOfScopeReply {
  constructor(
    private readonly messages: Repository<AiMessage>,
    private readonly ctx: TenantContextService,
    private readonly metrics: AiMetricsService,
    private readonly requests: AiRequestExecutionService,
    private readonly accounting: AiTurnAccounting,
    private readonly mirror: AiTimelineMirror,
    private readonly guards: AiTurnGuards,
    private readonly context: AiTurnContext,
  ) {}

  /**
   * F-10: finish a turn the scope guard refused, WITHOUT a model.
   *
   * It is still a turn — the visitor's message and the redirect are persisted (and
   * mirrored to the inbox on WhatsApp), the request is completed so a retry of the
   * same key replays it, and a metrics row records it with zero tokens. What it is
   * not: no quota was reserved (the caller checks before that), no retrieval, no
   * tool, no provider call and no cost row, and no usage row — nothing was spent.
   */
  async answerOutOfScope(p: {
    tenantId: string;
    session: Record<string, unknown> | undefined;
    aiConversationId: string;
    linkedConversationId: string | undefined;
    content: string;
    origin?: { waMessageId?: string; messageType?: string };
    onToken?: (delta: string) => void;
    requestKey: string;
    channel: AiExecutionTransport;
    route: string;
    feature: AiFeature;
    processing: ProcessingDescriptor;
    turnStart: number;
    category: ScopeCategory;
  }): Promise<OutOfScopeResponse> {
    this.guards.logScopeBlock(p.tenantId, p.aiConversationId, p.category);
    const reply = scopeRefusal(p.content);
    await this.messages.save(
      this.messages.create({
        ai_conversation_id: p.aiConversationId,
        tenant: { id: p.tenantId } as Tenant,
        role: AI_MESSAGE_ROLE.USER,
        content: p.content,
        tokens_used: 0,
      }),
    );
    if (p.linkedConversationId) {
      await this.mirror.mirrorToTimeline(
        p.tenantId,
        p.linkedConversationId,
        'CUSTOMER',
        p.content,
        p.origin,
      );
    }
    const assistant = await this.messages.save(
      this.messages.create({
        ai_conversation_id: p.aiConversationId,
        tenant: { id: p.tenantId } as Tenant,
        role: AI_MESSAGE_ROLE.ASSISTANT,
        content: reply,
        tokens_used: 0,
      }),
    );
    let mirroredMessageId: string | null = null;
    if (p.linkedConversationId) {
      const mirrored = await this.mirror.mirrorToTimeline(
        p.tenantId,
        p.linkedConversationId,
        'BOT',
        reply,
      );
      mirroredMessageId = mirrored?.id ?? null;
    }
    p.onToken?.(reply);
    await this.metrics.record({
      tenantId: this.accounting.meterTenantFor(
        p.tenantId,
        await this.context.resolveKnowledgeScope(p.session, p.tenantId),
      ),
      costOwner: this.accounting.costOwnerForTurn(),
      aiConversationId: p.aiConversationId,
      channel: p.channel,
      model: 'scope-guard',
      feature: p.feature,
      route: p.route,
      idempotencyKey: p.requestKey,
      streamed: false,
      fallback: false,
      success: true,
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      toolCallsCount: 0,
      toolSuccessCount: 0,
      toolFailureCount: 0,
      toolCallsTruncated: 0,
      promptDisclosureBlocked: false,
      toolExecMs: 0,
      totalLatencyMs: Date.now() - p.turnStart,
      correlationId: this.ctx.getCorrelationId(),
      actorUserId: this.ctx.getUser()?.guest
        ? null
        : (this.ctx.getUser()?.id ?? null),
      processing: p.processing,
    });
    const response = {
      message: assistant,
      retrievedChunks: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      streamed: false,
      fallback: false,
      lastTool: undefined as
        | { name: string; result: Record<string, unknown> }
        | undefined,
      mirroredMessageId,
    };
    await this.requests.complete(p.tenantId, p.requestKey, response);
    return response;
  }
}
