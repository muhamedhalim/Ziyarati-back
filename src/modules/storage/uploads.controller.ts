import { UploadRateLimit } from '../../common/throttler/upload-rate-limit.guard';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Ip,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import { StorageService } from './storage.service';
import {
  isGenericUploadDocType,
  isGenericUploadKey,
} from './generic-upload-doc-types';
import { UploadObjectDto } from './dto/upload-object.dto';
import { ObjectKeyDto } from './dto/object-key.dto';
import {
  DEFAULT_SIGNED_URL_TTL_SECONDS,
  MAX_UPLOAD_BYTES,
  MulterLimitsWithNestingDepth,
} from './storage.constants';

import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ROLE } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { AppError, ErrorCode } from '../../common/errors';
import { VerificationAuditService } from '../verification-audit/verification-audit.service';
import { NoEntitlementRequired } from '../subscription-billing/decorators/no-entitlement-required.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';

/** Minimal shape of a multer in-memory file (avoids a hard @types/multer dep). */
export interface UploadedFileLike {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

/** ZT-004b: bounds field-name nesting depth and non-file field count. */
const UPLOAD_LIMITS: MulterLimitsWithNestingDepth = {
  fileSize: MAX_UPLOAD_BYTES,
  fieldNestingDepth: 5,
  fields: 10,
};

/**
 * Generic private-file gateway backed by Amazon S3.
 *
 *  - `POST   /uploads`            owner/manager stream a file → returns its key.
 *  - `GET    /uploads/signed-url` short-lived presigned GET for a key they own.
 *  - `DELETE /uploads`            remove an object they own.
 *
 * Objects are namespaced by tenant (`<tenantId>/…`); every read/delete asserts
 * the caller owns the prefix (super-admins may address any key). The bucket is
 * never public — clients only ever see opaque keys and time-boxed URLs. Every
 * action is recorded in the verification audit trail with actor IP + user agent.
 */
@ApiTags('Uploads')
@NoEntitlementRequired(FeatureKey.CORE_WORKSPACE)
@Controller('uploads')
@UseGuards(RolesGuard)
@ApiBearerAuth('JWT-auth')
export class UploadsController {
  constructor(
    private readonly storage: StorageService,
    private readonly ctx: TenantContextService,
    private readonly audit: VerificationAuditService,
  ) {}

  private actorRole(): string | undefined {
    return this.ctx.getUser()?.roles?.[0];
  }

  /** 404 (never 403) for a key outside the generic gateway's segments: it must not confirm the object exists. */
  private assertGenericKey(key: string): void {
    if (!isGenericUploadKey(key)) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Object not found' });
    }
  }

  @ApiOperation({
    summary: 'Upload a private file to storage (owner/manager)',
    description:
      'Streams a `multipart/form-data` file to the private S3 bucket and returns its opaque `storageKey` plus metadata (incl. SHA-256). Allowed types: PDF, PNG, JPEG, WEBP. Content is validated by magic bytes — spoofed/corrupt files are rejected. Submit the returned `storageKey` to the consuming resource, never a URL.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'docType'],
      properties: {
        file: { type: 'string', format: 'binary' },
        docType: { type: 'string', example: 'commercial_registration' },
      },
    },
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: {
        storageKey: { type: 'string' },
        filename: { type: 'string' },
        mimeType: { type: 'string' },
        size: { type: 'number' },
        sha256: { type: 'string' },
      },
    },
  })
  @Post()
  @Roles(ROLE.OWNER, ROLE.MANAGER)
  @UploadRateLimit()
  @UseInterceptors(FileInterceptor('file', { limits: UPLOAD_LIMITS }))
  async upload(
    @UploadedFile() file: UploadedFileLike | undefined,
    @Body() dto: UploadObjectDto,
    @CurrentUser('id') userId: string,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    if (!file) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'No file uploaded. Send the file under the field name "file".',
      });
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `File exceeds the ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB limit.`,
      });
    }

    // F-43: this gateway may only store the kinds of object it is the access path for.
    // Module-owned kinds (customer files, exports, knowledge files, logos, ...) go through
    // their own endpoints, which apply that module's permission and branch scope.
    if (!isGenericUploadDocType(dto.docType)) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Unsupported docType for the generic upload gateway.',
      });
    }

    const tenantId = this.ctx.requireTenantId();
    const stored = await this.storage.upload({
      tenantId,
      docType: dto.docType,
      originalName: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
      buffer: file.buffer,
      // SUB-09: verification documents are uploaded BEFORE a clinic has a plan, and must stay
      // uploadable whatever its billing state; counted, never refused.
      quota: 'exempt',
    });

    try {
      await this.audit.record({
        tenantId,
        action: 'UPLOADED',
        docType: dto.docType,
        actor: { id: userId, role: this.actorRole(), ip, userAgent },
        metadata: {
          storageKey: stored.storageKey,
          size: stored.size,
          mimeType: stored.mimeType,
          sha256: stored.sha256,
        },
      });
    } catch (err) {
      // The caller gets an error and never learns the key, so nothing can ever
      // reference this object: remove it instead of leaving it behind.
      await this.storage.discardOrphan(stored.storageKey, tenantId);
      throw err;
    }
    return stored;
  }

  @ApiOperation({
    summary: 'Get a short-lived signed URL for a private object',
    description: `Returns a presigned GET URL valid for the configured TTL (default ${DEFAULT_SIGNED_URL_TTL_SECONDS}s). Owners/managers may only request keys under their own tenant prefix; super-admins may request any key. Each issuance is audited.`,
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        expiresIn: { type: 'number' },
      },
    },
  })
  @Get('signed-url')
  @Roles(ROLE.OWNER, ROLE.MANAGER, ROLE.SUPER_ADMIN)
  async signedUrl(
    @Query() query: ObjectKeyDto,
    @CurrentUser('id') userId: string,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    const superAdmin = this.ctx.isSuperAdmin();
    // F-43: a tenant caller may sign only the object kinds this gateway owns. Any other
    // segment is "not found", exactly like another tenant's key. Super-admins are unchanged.
    if (!superAdmin) this.assertGenericKey(query.key);
    const tenantId = superAdmin ? '' : this.ctx.requireTenantId();
    // Super-admins are not scoped to one tenant, so the "owning" tenant is
    // derived from the key itself — assertKeyBelongsToTenant still blocks
    // path traversal, it just no longer restricts *which* tenant's prefix.
    const effectiveTenantId = tenantId || query.key.split('/')[0];
    const url = await this.storage.getSignedDownloadUrl(
      query.key,
      effectiveTenantId,
    );

    await this.audit.record({
      tenantId: effectiveTenantId,
      action: 'VIEWED',
      actor: { id: userId, role: this.actorRole(), ip, userAgent },
      metadata: { storageKey: query.key, superAdmin },
    });
    return { url, expiresIn: this.storage.signedUrlTtlSeconds };
  }

  @ApiOperation({
    summary: 'Delete a private object (owner/manager)',
    description:
      'Permanently removes an object the caller owns. Used by the "replace" flow before re-uploading. Audited.',
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: { deleted: { type: 'boolean' } },
    },
  })
  @Delete()
  @Roles(ROLE.OWNER, ROLE.MANAGER)
  async remove(
    @Query() query: ObjectKeyDto,
    @CurrentUser('id') userId: string,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    // F-43: same boundary as signing; module-owned objects are deleted through their module.
    this.assertGenericKey(query.key);
    const tenantId = this.ctx.requireTenantId();
    await this.storage.deleteObject(query.key, tenantId);

    await this.audit.record({
      tenantId,
      action: 'DELETED',
      actor: { id: userId, role: this.actorRole(), ip, userAgent },
      metadata: { storageKey: query.key },
    });
    return { deleted: true };
  }
}
