import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { AiKnowledgeService } from './ai-knowledge.service';
import { KnowledgeSearchDto, SaveKnowledgeTemplateDto } from './dto/knowledge.dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { Roles } from '../../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { PERMISSION, ROLE } from '../../../rbac/rbac.constants';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../../core/tenant-context/active-tenant.guard';
import { RequireActiveSubscription } from '../../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../../subscription-billing/decorators/require-feature.decorator';
import { NoEntitlementRequired } from '../../subscription-billing/decorators/no-entitlement-required.decorator';
import { AdmitFeatureGrant } from '../../subscription-billing/decorators/admit-feature-grant.decorator';
import { FeatureKey } from '../../subscription-billing/feature-registry';

/**
 * Clinic knowledge overview, template and retrieval preview (/app/ai →
 * Knowledge). Reads need `ai.knowledge.read`; the template WRITE is pinned to
 * the clinic OWNER role server-side (RolesGuard) in addition to
 * `ai.knowledge.manage`, so neither a manager nor a custom role can write.
 * The tenant comes from the authenticated context, never from the request.
 *
 * Open to every plan: platform access is required, `ai.assistant` is not —
 * except for the retrieval preview, which embeds the question (AI work).
 */
@ApiTags('AI Knowledge')
@ApiBearerAuth('JWT-auth')
@Controller('ai/knowledge')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@NoEntitlementRequired(FeatureKey.CORE_WORKSPACE)
@AdmitFeatureGrant(FeatureKey.AI_ASSISTANT)
export class AiKnowledgeController {
  constructor(
    private readonly knowledge: AiKnowledgeService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Knowledge overview',
    description: `**Protected — \`ai.knowledge.read\`.** Completion %, source status counts, chunk/vector counts, last update and retrieval mode.`,
  })
  @ApiOkResponse({ description: 'Overview.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks `ai.knowledge.read`.' })
  @Get('overview')
  @RequirePermissions(PERMISSION.AI_KNOWLEDGE_READ)
  overview() {
    return this.knowledge.overview(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: 'Clinic data the assistant reads automatically',
    description: `**Protected — \`ai.knowledge.read\`.** Counts and gaps of the clinic's own records the assistant reads live (services, doctors, branches, specialties, insurers, closures, booking policies). Returns no records.`,
  })
  @ApiOkResponse({ description: 'Summary.' })
  @ApiForbiddenResponse({ description: 'Caller lacks `ai.knowledge.read`.' })
  @Get('clinic-data')
  @RequirePermissions(PERMISSION.AI_KNOWLEDGE_READ)
  clinicData() {
    return this.knowledge.clinicData(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: 'Clinic knowledge template',
    description: `**Protected — \`ai.knowledge.read\`.** Template structure, saved answers, completion and processing status.`,
  })
  @ApiOkResponse({ description: 'Template.' })
  @Get('template')
  @RequirePermissions(PERMISSION.AI_KNOWLEDGE_READ)
  template() {
    return this.knowledge.template(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: 'Save the clinic knowledge template',
    description: `**Protected — OWNER role + \`ai.knowledge.manage\`.** Validates, encrypts and stores the answers, then re-processes them into the knowledge base.`,
  })
  @ApiOkResponse({ description: 'Saved template (processing starts in the background).' })
  @ApiForbiddenResponse({ description: 'Caller is not the clinic owner.' })
  @Put('template')
  @UseGuards(RolesGuard)
  @Roles(ROLE.OWNER)
  @RequirePermissions(PERMISSION.AI_KNOWLEDGE_MANAGE)
  saveTemplate(@Body() dto: SaveKnowledgeTemplateDto) {
    return this.knowledge.saveTemplate(
      this.ctx.requireTenantId(),
      dto.answers,
      {
        clearLegacy: dto.clearLegacy,
      },
    );
  }

  @ApiOperation({
    summary: 'Retrieval preview',
    description: `**Protected — \`ai.knowledge.read\`.** Runs the assistant's own retriever for a question and returns the knowledge it would use, with its source.`,
  })
  @ApiOkResponse({ description: 'Matching knowledge.' })
  @RequireFeature(FeatureKey.AI_ASSISTANT)
  @Post('search')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.AI_KNOWLEDGE_READ)
  search(@Body() dto: KnowledgeSearchDto) {
    return this.knowledge.search(this.ctx.requireTenantId(), dto.query);
  }
}
