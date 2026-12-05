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
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { AppError, ErrorCode } from '../../common/errors';
import { ROLE } from '../../rbac/rbac.constants';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import {
  ListingNoteDto,
  ListingQueryDto,
  ListingReasonDto,
  ListingRequestChangesDto,
} from './dto/listing.dto';
import { sendPrivateImage } from './listing-cover.util';
import { MarketplaceListingService } from './marketplace-listing.service';
import { StorageService } from '../storage/storage.service';

/**
 * Spec 022 (T033, FR-L003) — super-admin review of clinic marketplace listings. Cross-tenant by
 * design. Every decision is audited (`audit_logs`, in the same transaction) and the clinic is told
 * (in-app + email). Illegal transition → 409 INVALID_TRANSITION; moved version → 409 STALE_LISTING.
 */
@ApiTags('Platform — marketplace listings')
@ApiBearerAuth('JWT-auth')
@Controller('platform/marketplace-listings')
@UseGuards(RolesGuard)
@Roles(ROLE.SUPER_ADMIN)
export class PlatformListingController {
  constructor(
    private readonly listings: MarketplaceListingService,
    private readonly storage: StorageService,
  ) {}

  @ApiOperation({
    summary: 'Listing queue (status, needs-recheck and search filters)',
  })
  @Get()
  list(@Query() query: ListingQueryDto) {
    return this.listings.list(query);
  }

  @ApiOperation({
    summary:
      'One clinic: profile, live readiness, history, and its other public-offer axes',
  })
  @Get(':tenantId')
  detail(@Param('tenantId', ParseUUIDPipe) tenantId: string) {
    return this.listings.detail(tenantId);
  }

  @ApiOperation({
    summary: "Stream a clinic's submitted cover image for review",
    description:
      'Streams the private object (the clinic may not be public yet) — never a bucket URL. 404 when there is no cover.',
  })
  @Get(':tenantId/cover')
  async cover(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Res({ passthrough: false }) res: Response,
  ): Promise<void> {
    const key = await this.listings.coverKey(tenantId);
    if (!key) throw new AppError(ErrorCode.NOT_FOUND, { message: 'No cover' });
    await sendPrivateImage(
      this.storage,
      key,
      tenantId,
      res,
      'private, no-cache',
    );
  }

  @ApiOperation({
    summary:
      'Approve (PENDING_REVIEW → APPROVED; re-checks readiness), or clear a re-check flag on an APPROVED listing',
  })
  @Post(':tenantId/approve')
  @HttpCode(HttpStatus.OK)
  approve(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: ListingNoteDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.listings.decide(tenantId, actorId, {
      decision: 'approve',
      dto,
    });
  }

  @ApiOperation({
    summary: 'Reject (PENDING_REVIEW → REJECTED); reason required',
  })
  @Post(':tenantId/reject')
  @HttpCode(HttpStatus.OK)
  reject(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: ListingReasonDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.listings.decide(tenantId, actorId, { decision: 'reject', dto });
  }

  @ApiOperation({
    summary:
      'Request changes (PENDING_REVIEW → CHANGES_REQUESTED; on APPROVED it stays public and is flagged)',
  })
  @Post(':tenantId/request-changes')
  @HttpCode(HttpStatus.OK)
  requestChanges(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: ListingRequestChangesDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.listings.decide(tenantId, actorId, {
      decision: 'request-changes',
      dto,
    });
  }

  @ApiOperation({
    summary:
      'Suspend (APPROVED → SUSPENDED, hidden from the marketplace); reason required',
  })
  @Post(':tenantId/suspend')
  @HttpCode(HttpStatus.OK)
  suspend(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: ListingReasonDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.listings.decide(tenantId, actorId, {
      decision: 'suspend',
      dto,
    });
  }

  @ApiOperation({ summary: 'Reinstate (SUSPENDED → APPROVED)' })
  @Post(':tenantId/reinstate')
  @HttpCode(HttpStatus.OK)
  reinstate(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: ListingNoteDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.listings.decide(tenantId, actorId, {
      decision: 'reinstate',
      dto,
    });
  }
}
