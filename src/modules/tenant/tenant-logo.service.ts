import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../common/errors';
import { StorageService } from '../storage/storage.service';
import {
  CLINIC_LOGO_DOC_TYPE,
  CLINIC_LOGO_MAX_BYTES,
  CLINIC_LOGO_MAX_DIMENSION,
  CLINIC_LOGO_MIN_DIMENSION,
  CLINIC_LOGO_UPLOAD_POLICY,
  assertPolicyContent,
  policyAllowsMime,
} from '../storage/storage.constants';
import { readImageSize } from '../storage/image-dimensions';
import { isStoredLogoKey } from './tenant-logo.util';

export interface LogoFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

/**
 * A clinic's public logo. The image lives in the private bucket under
 * `<tenantId>/clinic_logo/<uuid>.<ext>`; its key is stored in the existing
 * `tenants.logo_url` column. Every operation is keyed on the CALLER's tenant id
 * (never a client-supplied id/key), so there is no object reference to tamper with.
 */
@Injectable()
export class TenantLogoService {
  private readonly logger = new Logger(TenantLogoService.name);

  constructor(
    @InjectRepository(Tenant) private readonly tenants: Repository<Tenant>,
    private readonly storage: StorageService,
  ) {}

  /** Validates type, size, magic bytes and pixel dimensions BEFORE anything is stored. */
  private validate(file: LogoFile | undefined): asserts file is LogoFile {
    if (!file) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message:
          'No file uploaded. Send the image under the field name "file".',
      });
    }
    if (!policyAllowsMime(CLINIC_LOGO_UPLOAD_POLICY, file.mimetype)) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Unsupported logo type. Use PNG, JPEG or WEBP.',
      });
    }
    if (!file.buffer?.length || file.size > CLINIC_LOGO_MAX_BYTES) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `Logo must be a non-empty image up to ${CLINIC_LOGO_MAX_BYTES / 1024 / 1024} MB.`,
      });
    }
    assertPolicyContent(file.buffer, file.mimetype, CLINIC_LOGO_UPLOAD_POLICY);
    const size = readImageSize(file.buffer, file.mimetype);
    if (!size || size.width < 1 || size.height < 1) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'The image is corrupted or could not be read.',
      });
    }
    const { width, height } = size;
    if (
      width < CLINIC_LOGO_MIN_DIMENSION ||
      height < CLINIC_LOGO_MIN_DIMENSION ||
      width > CLINIC_LOGO_MAX_DIMENSION ||
      height > CLINIC_LOGO_MAX_DIMENSION
    ) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `Logo dimensions must be between ${CLINIC_LOGO_MIN_DIMENSION} and ${CLINIC_LOGO_MAX_DIMENSION} pixels (got ${width}×${height}).`,
      });
    }
  }

  /** Replaces the clinic's logo. The previous logo is kept until the new one is saved. */
  async setLogo(tenantId: string, file: LogoFile | undefined): Promise<Tenant> {
    this.validate(file);
    const tenant = await this.tenants.findOne({ where: { id: tenantId } });
    if (!tenant) throw new AppError(ErrorCode.TENANT_NOT_FOUND);

    const stored = await this.storage.upload(
      {
        tenantId,
        docType: CLINIC_LOGO_DOC_TYPE,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        buffer: file.buffer,
        // SUB-09: counted, never refused - a logo must be settable regardless of billing.
        quota: 'exempt',
      },
      CLINIC_LOGO_UPLOAD_POLICY,
    );

    const previous = tenant.logo_url;
    try {
      tenant.logo_url = stored.storageKey;
      await this.tenants.save(tenant);
    } catch (err) {
      // Nothing references the new object; the old logo is untouched.
      await this.storage
        .discardOrphan(stored.storageKey, tenantId)
        .catch(() => undefined);
      throw err;
    }
    await this.removeStored(tenantId, previous);
    return tenant;
  }

  /** Removes the clinic's logo; the public site falls back to its placeholder. */
  async clearLogo(tenantId: string): Promise<Tenant> {
    const tenant = await this.tenants.findOne({ where: { id: tenantId } });
    if (!tenant) throw new AppError(ErrorCode.TENANT_NOT_FOUND);
    const previous = tenant.logo_url;
    if (!previous) return tenant;
    tenant.logo_url = null;
    await this.tenants.save(tenant);
    await this.removeStored(tenantId, previous);
    return tenant;
  }

  /** Stream source for the owning clinic's dashboard preview. Null when no stored logo. */
  async getOwnLogoKey(tenantId: string): Promise<string | null> {
    const tenant = await this.tenants.findOne({
      where: { id: tenantId },
      select: { id: true, logo_url: true },
    });
    return isStoredLogoKey(tenant?.logo_url)
      ? (tenant!.logo_url as string)
      : null;
  }

  private async removeStored(tenantId: string, key?: string | null) {
    if (!isStoredLogoKey(key)) return; // legacy external URL / null: nothing in our bucket
    try {
      await this.storage.deleteObject(key as string, tenantId);
    } catch (err) {
      // The DB already points elsewhere; a leftover object is garbage, not a correctness bug.
      this.logger.warn(
        `Could not delete replaced clinic logo: ${(err as Error).message}`,
      );
    }
  }
}
