import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { VISIT_FEEDBACK_ANSWERS } from '../../entities/CRM/VisitFeedback';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { ListVisitFeedbackQueryDto } from './dto/list-visit-feedback.query.dto';
import { VisitFeedbackReadService } from './visit-feedback-read.service';

const S_ANSWER = { type: 'string', enum: [...VISIT_FEEDBACK_ANSWERS] };
const S_PAGE = {
  type: 'object',
  properties: {
    data: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          answer: S_ANSWER,
          answer_text: { type: 'string', example: 'Excellent' },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
          appointment: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              start_at: { type: 'string', format: 'date-time', nullable: true },
            },
          },
          customer: {
            type: 'object',
            nullable: true,
            properties: {
              id: { type: 'string', format: 'uuid' },
              full_name: { type: 'string', nullable: true },
            },
          },
        },
      },
    },
    total: { type: 'number', example: 12 },
    page: { type: 'number', example: 1 },
    limit: { type: 'number', example: 20 },
    counts: {
      type: 'object',
      example: { EXCELLENT: 8, GOOD: 3, NEEDS_IMPROVEMENT: 1, OTHER: 0 },
    },
  },
};

/**
 * WhatsApp journey audit, gap 8 — the answers patients tapped on post-visit
 * review requests. Same gate as the review list (`reviews.read`, reviews
 * feature, active clinic). Private to the clinic; never public.
 */
@ApiTags('Reviews')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.REVIEWS)
@Controller('reviews/visit-feedback')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class VisitFeedbackController {
  constructor(
    private readonly feedback: VisitFeedbackReadService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'List visit feedback (quick-reply answers to review requests)',
    description: `
**Protected — requires \`reviews.read\`. Clinic must be active.**

What patients tapped on a post-visit WhatsApp review request ("Excellent", "Good",
"Needs improvement", or a clinic template's own button as \`OTHER\`), newest first, one per
visit. Private to the clinic: never published, never a star rating. \`counts\` covers all of
the clinic's feedback, whatever the filter.

**Tenant scoping:** Only the caller's clinic feedback is returned.
    `.trim(),
  })
  @ApiOkResponse({ description: 'Paginated visit feedback.', schema: S_PAGE })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({
    description: 'Caller lacks `reviews.read`, or clinic inactive.',
  })
  @Get()
  @RequirePermissions(PERMISSION.REVIEWS_READ)
  list(@Query() query: ListVisitFeedbackQueryDto) {
    return this.feedback.list(this.ctx.requireTenantId(), query);
  }
}
