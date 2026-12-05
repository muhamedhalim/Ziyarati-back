import type { Readable } from 'stream';
import type { Response } from 'express';

import { AppError, ErrorCode } from '../../common/errors';
import { CLINIC_COVER_DOC_TYPE } from '../storage/storage.constants';
import type { StorageService } from '../storage/storage.service';
import { streamToResponse } from '../storage/stream-to-response';
import { logoVersion } from '../tenant/tenant-logo.util';

/** `?version=` is optional; anything but a positive integer is ignored, never guessed. */
export function parseListingVersion(v: string | undefined): number | undefined {
  if (v === undefined || !/^[1-9]\d{0,8}$/.test(v)) return undefined;
  return Number(v);
}

/**
 * Streams a private raster image (the clinic's own cover preview, or the platform review copy) —
 * never a bucket URL. Anything that is not PNG/JPEG/WEBP is refused as not found (SVG can carry script).
 */
export async function sendPrivateImage(
  storage: StorageService,
  key: string,
  tenantId: string,
  res: Response,
  cacheControl: string,
): Promise<void> {
  const { body, contentType, contentLength } = await storage.getObjectStream(
    key,
    tenantId,
  );
  if (!/^image\/(jpeg|png|webp)$/i.test(contentType)) {
    (body as Readable).destroy?.();
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'No cover' });
  }
  res.status(200);
  res.setHeader('Content-Type', contentType);
  if (contentLength !== undefined)
    res.setHeader('Content-Length', String(contentLength));
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  streamToResponse(body, res);
}

/** Object-key segment `StorageService.buildKey` derives from the cover docType. */
const COVER_SEGMENT = CLINIC_COVER_DOC_TYPE.replace(/-/g, '_');

/**
 * True when `key` is a cover object of this clinic: `<tenantId>/clinic_cover/<uuid>.<ext>`. Binding the
 * key to the tenant prefix and the segment means a stored value can never point the public stream
 * (or the replace-cleanup) at another object.
 */
export function isStoredCoverKey(
  key: string | null | undefined,
  tenantId: string,
): key is string {
  return (
    !!key &&
    !key.includes('..') &&
    key.startsWith(`${tenantId}/${COVER_SEGMENT}/`)
  );
}

/** Cache-busting version: the object's random filename, new on every upload. */
export function coverVersion(key: string): string {
  return logoVersion(key);
}

/**
 * Public URL of a clinic's cover (spec 022, T036): the anonymous streaming route, versioned so a
 * replaced cover never serves from a stale cache. The storage key itself is never returned publicly.
 */
export function publicClinicCoverUrl(
  clinicId: string,
  key: string | null | undefined,
): string | null {
  if (!isStoredCoverKey(key, clinicId)) return null;
  return `/api/v1/public/discovery/clinics/${clinicId}/cover?v=${coverVersion(key)}`;
}
