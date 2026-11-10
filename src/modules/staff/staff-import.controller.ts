import { UploadRateLimit } from '../../common/throttler/upload-rate-limit.guard';
import {
  Controller,
  Get,
  Post,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import { StaffImportService } from './staff-import.service';
import { STAFF_IMPORT_MAX_BYTES } from './staff-import.constants';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';
import type { UploadedFileLike } from '../storage/uploads.controller';
import type { MulterLimitsWithNestingDepth } from '../storage/storage.constants';

const IMPORT_UPLOAD_LIMITS: MulterLimitsWithNestingDepth = {
  fileSize: STAFF_IMPORT_MAX_BYTES,
  fieldNestingDepth: 5,
  fields: 10,
};

const FILE_BODY_SCHEMA = {
  type: 'object' as const,
  required: ['file'],
  properties: { file: { type: 'string' as const, format: 'binary' as const } },
};

/**
 * Bulk team-member import from an Excel (`.xlsx`) file. Import only ever
 * CREATES members, so it is gated by `staff.create` — the same permission as the
 * manual "Add team member" endpoint (`POST /staff/from-new-user`). Tenant id
 * always from TenantContext; every write goes through
 * `StaffService.createWithNewUser`.
 *
 * Registered BEFORE `StaffController` in `StaffModule` so the static
 * `staff/import/*` paths are never shadowed by `staff/:id`.
 */
@ApiTags('Staff Import')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.STAFF)
@Controller('staff/import')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class StaffImportController {
  constructor(
    private readonly importService: StaffImportService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Download the team-members Excel import template',
    description:
      '**Protected — `staff.create`. Clinic active.** A `.xlsx` with the expected header row, one example row and an instructions sheet.',
  })
  @ApiOkResponse({ description: 'Template file.' })
  @Get('template')
  @RequirePermissions(PERMISSION.STAFF_CREATE)
  async downloadTemplate(@Res() res: Response): Promise<void> {
    const buffer = await this.importService.buildTemplate();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="team-member-import-template.xlsx"',
    );
    res.send(buffer);
  }

  @ApiOperation({
    summary: 'Preview + validate a team-members import file',
    description:
      '**Protected — `staff.create`. Clinic active.** Parses the uploaded `.xlsx` and validates every row with the rules of `POST /staff/from-new-user`, plus role/branch resolution and duplicate e-mails inside the file. Nothing is written.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: FILE_BODY_SCHEMA })
  @ApiOkResponse({ description: 'Row-by-row validation preview.' })
  @Post('preview')
  @RequirePermissions(PERMISSION.STAFF_CREATE)
  @UploadRateLimit()
  @UseInterceptors(FileInterceptor('file', { limits: IMPORT_UPLOAD_LIMITS }))
  preview(@UploadedFile() file: UploadedFileLike | undefined) {
    return this.importService.validateFile(this.ctx.requireTenantId(), file);
  }

  @ApiOperation({
    summary: 'Import validated team members',
    description:
      '**Protected — `staff.create`. Clinic active.** Re-parses and re-validates the file (a prior `/preview` is never trusted), then creates every still-valid row through the same service as the manual form; a temporary password is e-mailed to each member and never returned. Invalid rows are skipped and reported individually.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: FILE_BODY_SCHEMA })
  @ApiOkResponse({ description: 'Import summary with per-row errors.' })
  @Post('commit')
  @RequirePermissions(PERMISSION.STAFF_CREATE)
  @UploadRateLimit()
  @UseInterceptors(FileInterceptor('file', { limits: IMPORT_UPLOAD_LIMITS }))
  commit(
    @UploadedFile() file: UploadedFileLike | undefined,
    @CurrentUser('permissions') callerPermissions: string[],
    @CurrentUser('id') actorUserId: string,
  ) {
    return this.importService.commit(this.ctx.requireTenantId(), file, {
      permissions: callerPermissions,
      userId: actorUserId,
    });
  }
}
