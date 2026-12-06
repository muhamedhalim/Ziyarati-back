import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ROLE } from '../../rbac/rbac.constants';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import {
  PlatformReviewsQueryDto,
  ReviewModerationReasonDto,
} from './dto/review-moderation.dto';
import { ReviewModerationService } from './review-moderation.service';

/**
 * Spec 022 (T063) — super-admin moderation of verified reviews (contracts/reviews.md §Moderation).
 * Cross-tenant by design; every decision is audited in the same transaction.
 */
@ApiTags('Platform — reviews')
@ApiBearerAuth('JWT-auth')
@Controller('platform/reviews')
@UseGuards(RolesGuard)
@Roles(ROLE.SUPER_ADMIN)
export class PlatformReviewsController {
  constructor(private readonly moderation: ReviewModerationService) {}

  @ApiOperation({
    summary: 'Review moderation queue (status, clinic and reported filters)',
  })
  @Get()
  list(@Query() query: PlatformReviewsQueryDto) {
    return this.moderation.list(query);
  }

  @ApiOperation({ summary: 'Hide a published or held review; reason required' })
  @Post(':id/hide')
  @HttpCode(HttpStatus.OK)
  hide(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReviewModerationReasonDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.moderation.decide(id, actorId, 'hide', dto.reason);
  }

  @ApiOperation({ summary: 'Restore a hidden review; reason required' })
  @Post(':id/restore')
  @HttpCode(HttpStatus.OK)
  restore(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReviewModerationReasonDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.moderation.decide(id, actorId, 'restore', dto.reason);
  }

  @ApiOperation({
    summary: 'Publish a review the automated checks held (PENDING_CHECK)',
  })
  @Post(':id/publish')
  @HttpCode(HttpStatus.OK)
  publish(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') actorId: string,
  ) {
    return this.moderation.decide(id, actorId, 'publish');
  }
}
