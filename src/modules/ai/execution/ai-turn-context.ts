import { AI_CHANNEL } from '../../ai-orchestrator/ai-channel.constants';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AiAgent } from '../../../entities/AI Agent/AiAgent';

import { AiChatMessage } from '../providers/ai-provider.interface';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { AiToolDispatchService } from '../tools/ai-tool-dispatch.service';
import { BOOKING_CONTEXT_MUTATING_TOOLS } from '../tools/ai-public-booking-tools.constants';
import { PublicBookingContextService } from '../../public-booking/public-booking-context.service';
import {
  AiToolCall,
  AiToolDefinition,
} from '../providers/ai-provider.interface';
import { AI_MESSAGE_ROLE } from '../ai.constants';
import { AiFeature, featureForChannel } from './ai-execution.constants';
import { AiPromptService } from '../ai-prompt.service';
import { PromptBudgetTelemetry } from '../prompt/ai-prompt-budget.service';
import {
  composeClinicDirectives,
  composeClinicInstructions,
  DEFAULT_ASSISTANT_SYSTEM_PROMPT,
  DEFAULT_PUBLIC_BOOKING_SYSTEM_PROMPT,
  DEFAULT_WHATSAPP_SYSTEM_PROMPT,
} from '../prompt/default-system-prompt';
import { describeToday } from '../prompt/turn-clock';
import { SystemSettingService } from '../../platform/system-setting.service';
import { SettingKey } from '../../platform/settings.registry';
import { eligibleClinicSql } from '../../public-discovery/public-eligibility';
import { type AiExecutionTransport } from './ai-turn-contracts';
import {
  AI_TOOL_SURFACE,
  toolSurfaceFor,
  toolsForSurface,
} from '../tools/ai-tool-surface';

/**
 * What a turn runs with: model defaults, the tool set and system prompt for
 * the surface, the clinic directives, the pinned booking state and the
 * knowledge scope.
 *
 * Part of `AiExecutionService`, moved out verbatim (audit P-01): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AiTurnContext {
  constructor(
    private readonly dataSource: DataSource,
    private readonly dispatch: AiToolDispatchService,
    private readonly ctx: TenantContextService,
    private readonly platformSettings: SystemSettingService,
    private readonly bookingContext: PublicBookingContextService,
    private readonly directives: AiPromptService,
    private readonly logger: Logger,
  ) {}

  /**
   * A per-agent `temperature` always wins (seeded from `AI_DEFAULT_TEMP` at
   * agent-creation time, then editable independently). When there is no
   * agent row at all — the guest/public widget always hits this, since it
   * runs against the discovery tenant with no `AiAgent` — the platform
   * setting must still be consulted here rather than left to
   * `OpenAiChatProvider`'s own `?? 0.2` fallback, or a super admin changing
   * `ai.default_temperature` would never affect that surface.
   */
  async resolveTemperature(agent?: AiAgent): Promise<number> {
    if (agent) return Number(agent.temperature);
    return this.platformSettings.getTyped<number>(SettingKey.AI_DEFAULT_TEMP);
  }

  /**
   * The platform's configured model — `ai.default_model` from
   * `/platform/system-settings` — handed to the router as the default it lands
   * on when nothing more specific applies.
   *
   * The exact counterpart of `resolveTemperature` above, and it exists for the
   * same reason: the guest/public widget runs against the discovery tenant with
   * no `AiAgent` row, so without this the setting would govern only agents
   * created after it was changed, and the widget would run on whatever
   * `AI_FALLBACK_MODEL` said. That is what made the setting a seed value rather
   * than the platform's model configuration.
   *
   * `getTyped` is served from `SystemSettingService`'s 30 s in-process cache, so
   * this adds no per-message query (see the caching note on that class).
   */
  async resolveDefaultModel(): Promise<string> {
    return this.platformSettings.getTyped<string>(SettingKey.AI_DEFAULT_MODEL);
  }

  /**
   * The tools this turn offers the model. The policy is `toolsForSurface` (one
   * place, shared with the default prompt below via the same surface).
   *
   * `channel` is REQUIRED (not defaulted) so a call site that forgets to pass
   * it fails to compile rather than silently falling through to the staff
   * surface, which would hand a WhatsApp turn the cross-tenant discovery tools.
   */
  availableTools(channel: AiExecutionTransport): AiToolDefinition[] {
    const user = this.ctx.getUser();
    return toolsForSurface(
      toolSurfaceFor(user, channel),
      user?.permissions ?? [],
    );
  }

  /**
   * The platform default system prompt for a turn whose agent supplies none.
   *
   * Decided from the same surface as `availableTools()`, so the instructions always
   * describe the toolset the model was actually handed: only the public widget
   * is told about `list_cities`, because only it is offered that tool; only
   * WhatsApp is told to start from `list_clinic_branches`, because only it is
   * offered that (own-clinic, not cross-tenant) discovery toolset.
   *
   * Platform-owned code constants, never a clinic-selectable `ai_prompts` row —
   * agents, models and prompts are Admin-controlled configuration.
   */
  private defaultSystemPrompt(channel: AiExecutionTransport): string {
    switch (toolSurfaceFor(this.ctx.getUser(), channel)) {
      case AI_TOOL_SURFACE.PUBLIC_GUEST:
        return DEFAULT_PUBLIC_BOOKING_SYSTEM_PROMPT;
      case AI_TOOL_SURFACE.WHATSAPP_PATIENT:
        return DEFAULT_WHATSAPP_SYSTEM_PROMPT;
      case AI_TOOL_SURFACE.CLINIC_STAFF:
        return DEFAULT_ASSISTANT_SYSTEM_PROMPT;
    }
  }

  /**
   * F-12: the prompt a turn runs under = the platform core for its surface, with
   * the clinic's agent text (when there is one) ON TOP of it.
   *
   * Before, `agent.system_prompt || default` — the agent text REPLACED the core,
   * so a clinic Owner's one-line persona removed the clinical-safety boundary, the
   * no-invention rule and the WhatsApp own-clinic rules. `corePrompt` and
   * `clinicInstructions` are returned apart because the budget truncates them
   * separately; `effectiveSystemPrompt` is both together, which is what the
   * disclosure check has to protect from being recited.
   */
  composeSystemPrompt(
    channel: AiExecutionTransport,
    agent: AiAgent | undefined,
    clinicDirectives?: string,
  ): {
    corePrompt: string;
    clinicInstructions: string | undefined;
    clinicDirectives: string | undefined;
    effectiveSystemPrompt: string;
  } {
    const corePrompt = this.defaultSystemPrompt(channel);
    const clinicInstructions = composeClinicInstructions(agent?.system_prompt);
    return {
      corePrompt,
      clinicInstructions,
      clinicDirectives,
      // Everything the model is told in the clinic's name is part of what the
      // disclosure check must keep from being recited back.
      effectiveSystemPrompt: [corePrompt, clinicInstructions, clinicDirectives]
        .filter(Boolean)
        .join('\n\n'),
    };
  }

  /**
   * The framed block of this clinic's ACTIVE directives (Prompts tab), or
   * `undefined`. Read fresh on every turn, so activating, deactivating or
   * deleting a directive changes the very next reply.
   *
   * `scopeTenantId` is the server-resolved owner of the turn: the conversation
   * tenant, or — on the public widget only — the clinic `resolveKnowledgeScope`
   * re-validated against live data. Never a request value. A guest still on the
   * shared discovery tenant has no clinic yet and so no directives.
   *
   * Never throws: a failed read degrades to "no directives" (the platform core
   * is untouched), logged with identifiers only — same posture as
   * `buildBookingContext`.
   */
  async loadClinicDirectives(
    scopeTenantId: string,
    conversationTenantId: string,
    agent: AiAgent | undefined,
  ): Promise<string | undefined> {
    if (this.ctx.getUser()?.guest && scopeTenantId === conversationTenantId) {
      return undefined;
    }
    try {
      return composeClinicDirectives(
        await this.directives.findActiveForTurn(scopeTenantId, agent?.id),
      );
    } catch (err) {
      this.logger.warn(
        `clinic directives unavailable (tenant=${scopeTenantId}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return undefined;
    }
  }

  /**
   * The ESTABLISHED BOOKING CONTEXT block for a PUBLIC turn, or `undefined`.
   *
   * Public surfaces only: it is built from the anonymous booking session, which
   * no authenticated staff turn has. Never throws — a turn must still be
   * answerable when this cannot be produced, so a failure degrades to no block
   * rather than to no reply.
   */
  async buildBookingContext(
    tenantId: string,
    aiConversationId: string,
    channel?: AiExecutionTransport,
  ): Promise<string | undefined> {
    const user = this.ctx.getUser();
    // F-28: a WhatsApp patient is not a guest, but their turns have the same
    // amnesia — the own-clinic working set is that channel's pinned block. It
    // always carries today's date, so a WhatsApp turn never resolves "tomorrow"
    // from the model's memory.
    const ownClinic = !user?.guest && !!user && channel === AI_CHANNEL.WHATSAPP;
    if (!user?.guest && !ownClinic) return undefined;
    try {
      if (ownClinic) {
        return (
          (await this.dispatch.describeOwnClinicContext(
            tenantId,
            aiConversationId,
          )) ?? undefined
        );
      }
      return (
        (await this.bookingContext.describeSelection(
          tenantId,
          aiConversationId,
          user,
        )) ?? undefined
      );
    } catch (err) {
      this.logger.warn(
        `booking context unavailable for ${aiConversationId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      // The working set could not be read, the date still can: a turn must not
      // lose its clock because a branch lookup failed.
      return ownClinic
        ? `ESTABLISHED BOOKING CONTEXT\n- ${describeToday()}`
        : undefined;
    }
  }

  /**
   * Rebuilds the pinned booking-context system message IN PLACE after a tool
   * call changed the selection, so the model never sees a fresh tool result
   * sitting beside a stale statement of what has been established.
   *
   * Identified by position, not by content: it is the SECOND system message,
   * the only other one being the turn's own system prompt. Replaced when the
   * refreshed block still has content, removed when the selection has become
   * empty — leaving the old text in place would be worse than having none.
   */
  async refreshBookingContext(
    messages: AiChatMessage[],
    tenantId: string,
    aiConversationId: string,
    calls: AiToolCall[],
    channel: AiExecutionTransport,
  ): Promise<AiChatMessage[]> {
    if (!calls.some((c) => BOOKING_CONTEXT_MUTATING_TOOLS.has(c.name))) {
      return messages;
    }
    const refreshed = await this.buildBookingContext(
      tenantId,
      aiConversationId,
      channel,
    );
    const systemIndexes = messages
      .map((m, i) => (m.role === 'system' ? i : -1))
      .filter((i) => i >= 0);
    const slot = systemIndexes[1];

    if (slot === undefined) {
      // No block was pinned at assembly time (nothing had been selected yet) —
      // a `select_*` inside this very turn has now created one.
      if (!refreshed) return messages;
      const after = systemIndexes[0] ?? -1;
      const next = [...messages];
      next.splice(after + 1, 0, { role: 'system', content: refreshed });
      return next;
    }
    const next = [...messages];
    if (refreshed) next[slot] = { role: 'system', content: refreshed };
    else next.splice(slot, 1);
    return next;
  }

  /**
   * WHICH tenant's Knowledge this turn may retrieve.
   *
   * For every authenticated surface this is simply the conversation's own
   * tenant — unchanged, and the only value RAG has ever been given.
   *
   * The public widget is the exception. An anonymous visitor's socket is
   * authenticated into the shared `__guest_discovery__` tenant, which owns the
   * chat rows and NOTHING else — so retrieving under it can only ever return
   * zero chunks, which is exactly why a clinic's Knowledge never reached the
   * public chatbot. Once the visitor has actually chosen a clinic, that
   * clinic's own Knowledge becomes the right scope.
   *
   * Why `selectedClinicId` is safe to scope on, and why it is not a client
   * `tenantId` override:
   *  - It is absent from `SESSION_CLIENT_PATCHABLE_KEYS`, so `patchFromClient`
   *    silently drops it: no socket payload, DTO or tool argument can write it.
   *  - Its ONLY writer is `AiToolDispatchService.selectClinic`, via
   *    `PublicBookingContextService.patchSelection`, and only AFTER
   *    `PublicDiscoveryService.clinicDetail` has proven the clinic is APPROVED,
   *    active, not soft-deleted and opted in to public booking.
   *  - Its platform access is deliberately NOT required (owner decision
   *    2026-12-09): a clinic that is visible on ZiyaraBooking but locked keeps
   *    its Knowledge in the assistant, so a visitor on its page still gets real
   *    answers about it; only an online booking is refused (SUB-18).
   *  - It is re-validated HERE on every turn against live data, not trusted as
   *    recorded, so an opt-out or deactivation mid-conversation takes effect
   *    immediately — the same posture as
   *    `PublicBookingContextService.resolveTenantFromBranch`.
   *
   * Fails closed: before a clinic is selected, or if the recorded one is no
   * longer publicly bookable, the scope stays the conversation's own tenant.
   * Exactly ONE tenant id is ever returned, so retrieval remains single-tenant
   * and cross-clinic reads are impossible.
   */
  async resolveKnowledgeScope(
    session: Record<string, unknown> | undefined,
    conversationTenantId: string,
  ): Promise<string> {
    const selected = session?.selectedClinicId;
    if (typeof selected !== 'string' || !selected.trim()) {
      return conversationTenantId;
    }
    if (selected === conversationTenantId) return conversationTenantId;

    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT t.id
         FROM tenants t
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE t.id = $1
          AND ${eligibleClinicSql({ lock: 'visible' })}
        LIMIT 1`,
      [selected],
    );
    return rows[0]?.id ?? conversationTenantId;
  }

  /**
   * The customer this conversation is bound to, when known server-side (e.g.
   * a WhatsApp contact linked via `sessionPatch.context.customerId` — see
   * `WhatsappInboundAiService`). Never trusted from the model; only ever read
   * from the persisted `AiConversation.session` jsonb column.
   */
  sessionCustomerId(
    session: Record<string, unknown> | undefined,
  ): string | undefined {
    const context = session?.context as Record<string, unknown> | undefined;
    const customerId = context?.customerId;
    return typeof customerId === 'string' && customerId.trim()
      ? customerId
      : undefined;
  }

  mapRole(role: string): 'system' | 'user' | 'assistant' {
    if (role === AI_MESSAGE_ROLE.ASSISTANT) return 'assistant';
    if (role === AI_MESSAGE_ROLE.SYSTEM) return 'system';
    return 'user';
  }

  /**
   * Delegates to the shared channel→feature map. `route`
   * (`ai.chat.<channel>`) remains the finer per-channel key; this coarse value
   * is what the feature-keyed policies consume.
   */
  featureForChannel(channel: string): AiFeature {
    return featureForChannel(channel);
  }

  totalTruncated(t: PromptBudgetTelemetry): number {
    return (
      t.truncatedSystemTokens +
      t.truncatedHistoryTokens +
      t.truncatedRagTokens +
      t.truncatedMemoryTokens +
      t.truncatedToolTokens +
      t.truncatedToolSchemaTokens
    );
  }

  /**
   * Atomically increment the monthly cost row (tenant-level). Same race-safety
   * rationale as recordUsage; conflict target is UNIQUE(tenantId, period_month).
   * `cost` is pre-computed via `computeCost` (shared with the metrics recorder,
   * so both stores always agree on the same figure for the same turn).
   */
}
