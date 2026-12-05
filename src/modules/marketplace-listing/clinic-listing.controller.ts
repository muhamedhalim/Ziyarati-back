import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';

import { AppError, ErrorCode } from '../../common/errors';
import { UploadRateLimit } from '../../common/throttler/upload-rate-limit.guard';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import {
  CLINIC_COVER_MAX_BYTES,
  type MulterLimitsWithNestingDepth,
} from '../storage/storage.constants';
import { StorageService } from '../storage/storage.service';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { NoEntitlementRequired } from '../subscription-billing/decorators/no-entitlement-required.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { ListingVersionDto, UpdateListingDto } from './dto/listing.dto';
import { ListingCoverService, type CoverFile } from './listing-cover.service';
import { parseListingVersion, sendPrivateImage } from './listing-cover.util';
import { MarketplaceListingService } from './marketplace-listing.service';

const COVER_UPLOAD_LIMITS: MulterLimitsWithNestingDepth = {
  fileSize: CLINIC_COVER_MAX_BYTES,
  files: 1,
  fieldNestingDepth: 5,
  fields: 2,
};

/**
 * Spec 022 (T033, T036) — the clinic's own ZiyaraBooking marketplace listing. Always the caller's
 * tenant: no id in the path, so another clinic's listing cannot be addressed. `marketplace.listing.manage`
 * (owner, manager by default).
 */
@ApiTags('Marketplace listing')
@ApiBearerAuth('JWT-auth')
// The marketplace profile belongs to the always-on workspace, not a togglable capability
// (metadata only), and closes with the rest of the workspace when the clinic has no platform
// access (SUB-06) — such a clinic is not publicly listed anyway (public eligibility requires it).
@RequireActiveSubscription()
@NoEntitlementRequired(FeatureKey.CORE_WORKSPACE)
@Controller('marketplace-listing')
@UseGuards(PermissionsGuard)
@RequirePermissions(PERMISSION.MARKETPLACE_LISTING_MANAGE)
export class ClinicListingController {
  constructor(
    private readonly listings: MarketplaceListingService,
    private readonly covers: ListingCoverService,
    private readonly storage: StorageService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary:
      'My marketplace listing: status, description, readiness checklist, history',
  })
  @Get('me')
  getMine() {
    return this.listings.getMine(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: 'Edit my marketplace description',
    description:
      'On an APPROVED listing the clinic stays public and the listing is flagged for re-check.',
  })
  @Patch('me')
  updateMine(@Body() dto: UpdateListingDto) {
    return this.listings.updateMine(this.ctx.requireTenantId(), dto);
  }

  @ApiOperation({
    summary: 'Submit my listing for platform review',
    description:
      '422 LISTING_NOT_READY with `context.unmet` when a requirement is missing; 409 INVALID_TRANSITION from a non-submittable status.',
  })
  @Post('me/submit')
  @HttpCode(HttpStatus.OK)
  submit(@Body() dto: ListingVersionDto) {
    return this.listings.submit(
      this.ctx.requireTenantId(),
      this.ctx.getUser()?.id ?? null,
      dto,
    );
  }

  @ApiOperation({
    summary: 'Upload / replace my marketplace cover image',
    description:
      '`multipart/form-data`, the image under `file` (PNG, JPEG or WEBP, at most 3 MB, at least 960×320 px). ' +
      "Always the caller's clinic. On an APPROVED listing the clinic stays public and the listing is flagged " +
      'for re-check. Optional `?version=` → 409 STALE_LISTING when the listing has moved.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @Put('me/cover')
  @UploadRateLimit()
  @UseInterceptors(FileInterceptor('file', { limits: COVER_UPLOAD_LIMITS }))
  uploadCover(
    @UploadedFile() file: CoverFile | undefined,
    @Query('version') version?: string,
  ) {
    return this.covers.setCover(
      this.ctx.requireTenantId(),
      file,
      parseListingVersion(version),
    );
  }

  @ApiOperation({
    summary: 'Remove my marketplace cover image',
    description:
      'Optional `?version=` → 409 STALE_LISTING when the listing has moved.',
  })
  @Delete('me/cover')
  removeCover(@Query('version') version?: string) {
    return this.covers.clearCover(
      this.ctx.requireTenantId(),
      parseListingVersion(version),
    );
  }

  @ApiOperation({
    summary: 'Stream my marketplace cover image (dashboard preview)',
    description:
      'Streams the private object — never a bucket URL. 404 when there is no cover.',
  })
  @Get('me/cover')
  async streamCover(@Res({ passthrough: false }) res: Response): Promise<void> {
    const tenantId = this.ctx.requireTenantId();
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
}
