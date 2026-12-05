import { Injectable, Logger } from '@nestjs/common';

import { AppError, ErrorCode } from '../../common/errors';
import { readImageSize } from '../storage/image-dimensions';
import {
  CLINIC_COVER_DOC_TYPE,
  CLINIC_COVER_MAX_BYTES,
  CLINIC_COVER_MAX_DIMENSION,
  CLINIC_COVER_MIN_HEIGHT,
  CLINIC_COVER_MIN_WIDTH,
  CLINIC_COVER_UPLOAD_POLICY,
  assertPolicyContent,
  policyAllowsMime,
} from '../storage/storage.constants';
import { StorageService } from '../storage/storage.service';
import type { LogoFile } from '../tenant/tenant-logo.service';
import { MarketplaceListingService } from './marketplace-listing.service';

export type CoverFile = LogoFile;

/**
 * The cover image of a clinic's ZiyaraBooking page (spec 022, T036). Mirrors the clinic logo
 * (`TenantLogoService`): the image sits in the private bucket under `<tenantId>/clinic_cover/`, its key
 * in `clinic_marketplace_listings.cover_storage_key`, and every operation is keyed on the caller's
 * tenant — there is no id or key in the request. The previous object is deleted only after the
 * listing points at the new one.
 */
@Injectable()
export class ListingCoverService {
  private readonly logger = new Logger(ListingCoverService.name);

  constructor(
    private readonly storage: StorageService,
    private readonly listings: MarketplaceListingService,
  ) {}

  /** Type, size, magic bytes and pixel dimensions are checked before anything is stored. */
  private validate(file: CoverFile | undefined): asserts file is CoverFile {
    if (!file) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message:
          'No file uploaded. Send the image under the field name "file".',
      });
    }
    if (!policyAllowsMime(CLINIC_COVER_UPLOAD_POLICY, file.mimetype)) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Unsupported cover type. Use PNG, JPEG or WEBP.',
      });
    }
    if (!file.buffer?.length || file.size > CLINIC_COVER_MAX_BYTES) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `The cover must be a non-empty image up to ${CLINIC_COVER_MAX_BYTES / 1024 / 1024} MB.`,
      });
    }
    assertPolicyContent(file.buffer, file.mimetype, CLINIC_COVER_UPLOAD_POLICY);
    const size = readImageSize(file.buffer, file.mimetype);
    if (!size || size.width < 1 || size.height < 1) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'The image is corrupted or could not be read.',
      });
    }
    const { width, height } = size;
    if (
      width < CLINIC_COVER_MIN_WIDTH ||
      height < CLINIC_COVER_MIN_HEIGHT ||
      width > CLINIC_COVER_MAX_DIMENSION ||
      height > CLINIC_COVER_MAX_DIMENSION
    ) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `The cover must be at least ${CLINIC_COVER_MIN_WIDTH}×${CLINIC_COVER_MIN_HEIGHT} pixels and at most ${CLINIC_COVER_MAX_DIMENSION} per side (got ${width}×${height}).`,
      });
    }
  }

  async setCover(
    tenantId: string,
    file: CoverFile | undefined,
    version?: number,
  ) {
    this.validate(file);
    const stored = await this.storage.upload(
      {
        tenantId,
        docType: CLINIC_COVER_DOC_TYPE,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        buffer: file.buffer,
        // Like the logo: counted, never refused — a public page must be completable on any plan.
        quota: 'exempt',
      },
      CLINIC_COVER_UPLOAD_POLICY,
    );
    let previous: string | null;
    try {
      previous = await this.listings.replaceCoverKey(
        tenantId,
        stored.storageKey,
        version,
      );
    } catch (err) {
      // Nothing references the new object; the listing still points at the old one.
      await this.storage
        .discardOrphan(stored.storageKey, tenantId)
        .catch(() => undefined);
      throw err;
    }
    await this.removeStored(tenantId, previous);
    return this.listings.getMine(tenantId);
  }

  async clearCover(tenantId: string, version?: number) {
    const previous = await this.listings.replaceCoverKey(
      tenantId,
      null,
      version,
    );
    await this.removeStored(tenantId, previous);
    return this.listings.getMine(tenantId);
  }

  private async removeStored(tenantId: string, key: string | null) {
    if (!key) return;
    try {
      await this.storage.deleteObject(key, tenantId);
    } catch (err) {
      // The listing already points elsewhere; a leftover object is garbage, not a correctness bug.
      this.logger.warn(
        `Could not delete a replaced clinic cover: ${(err as Error).message}`,
      );
    }
  }
}
