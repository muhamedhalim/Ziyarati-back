import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { SendMessageDto } from '../ai/dto/send-message.dto';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { AiOrchestratorService } from './ai-orchestrator.service';

const S_ERROR = {
  type: 'object',
  properties: {
    statusCode: { type: 'number' },
    errorCode: { type: 'string' },
    message: { type: 'string' },
    requestId: { type: 'string', format: 'uuid' },
    timestamp: { type: 'string', format: 'date-time' },
  },
};

const S_SEND_RESULT = {
  type: 'object',
  properties: {
    message: {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        role: { type: 'string', example: 'assistant' },
        content: { type: 'string' },
        tokens_used: { type: 'number' },
        created_at: { type: 'string', format: 'date-time' },
      },
    },
    retrievedChunks: { type: 'number', example: 3 },
    usage: {
      type: 'object',
      properties: {
        promptTokens: { type: 'number' },
        completionTokens: { type: 'number' },
        totalTokens: { type: 'number' },
      },
    },
    fallback: {
      type: 'boolean',
      example: true,
      description:
        'True when produced by the no-op provider (no real LLM configured).',
    },
  },
};

/**
 * `POST /ai/conversations/:id/messages` — a message turn on an existing AI
 * conversation.
 *
 * Same path, guards, permission and response as when it lived on
 * `AiConversationController` (AI module); it moved here so the turn goes
 * through `AiOrchestratorService`, the one entry point to the AI engine
 * (architecture audit X-01). The AI module cannot depend on the orchestrator
 * without an import cycle, so the route belongs to the orchestrator module.
 */
@ApiTags('AI Conversations')
@ApiBearerAuth('JWT-auth')
@Controller('ai/conversations')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.AI_ASSISTANT)
export class AiConversationTurnController {
  constructor(
    private readonly orchestrator: AiOrchestratorService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Send a message (RAG turn)',
    description: `
**Protected — requires \`ai.conversations.manage\`. Clinic must be active.**

Runs the RAG pipeline transactionally: persists the user message → retrieves
knowledge context for the agent → assembles the prompt → calls the provider
abstraction (no-op fallback by default) → persists the assistant message →
records usage + cost. 422 if the conversation is not ACTIVE. 403 for a
WhatsApp conversation (only the WhatsApp bridge may run that channel).
    `.trim(),
  })
  @ApiParam({
    name: 'id',
    description: 'AI conversation UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiCreatedResponse({
    description: 'Assistant reply + usage.',
    schema: S_SEND_RESULT,
  })
  @ApiBadRequestResponse({ description: 'Validation failed.', schema: S_ERROR })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description:
      'Caller lacks `ai.conversations.manage`, clinic inactive, or the conversation belongs to a bridge-owned channel (WhatsApp).',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'AI conversation not found.',
    schema: S_ERROR,
  })
  @ApiUnprocessableEntityResponse({
    description: 'Conversation is not ACTIVE.',
    schema: S_ERROR,
  })
  @Post(':id/messages')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PERMISSION.AI_CONVERSATIONS_MANAGE)
  send(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SendMessageDto) {
    return this.orchestrator.sendToConversation(
      this.ctx.requireTenantId(),
      id,
      dto,
    );
  }
}
