import { AppError, ErrorCode } from '../../common/errors';
import { PublicDiscoveryService } from '../public-discovery/public-discovery.service';
import { ListingCoverService, type CoverFile } from './listing-cover.service';
import {
  isStoredCoverKey,
  parseListingVersion,
  publicClinicCoverUrl,
} from './listing-cover.util';

/** Spec 022 (T036) — the marketplace cover image: upload checks, replace order, public resolution. */

const TENANT = '11111111-1111-4111-8111-111111111111';
const OLD_KEY = `${TENANT}/clinic_cover/aaaa.png`;
const NEW_KEY = `${TENANT}/clinic_cover/bbbb.png`;

function png(w: number, h: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}
const file = (
  buffer: Buffer,
  mimetype = 'image/png',
  name = 'cover.png',
): CoverFile => ({
  originalname: name,
  mimetype,
  size: buffer.length,
  buffer,
});

function build(previous: string | null = OLD_KEY) {
  const storage = {
    upload: jest.fn().mockResolvedValue({ storageKey: NEW_KEY }),
    deleteObject: jest.fn().mockResolvedValue(undefined),
    discardOrphan: jest.fn().mockResolvedValue(undefined),
  };
  const listings = {
    replaceCoverKey: jest.fn().mockResolvedValue(previous),
    getMine: jest.fn().mockResolvedValue({ coverVersion: 'bbbb' }),
  };
  const service = new ListingCoverService(storage as never, listings as never);
  return { service, storage, listings };
}

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: AppError) => e.code,
  );

describe('ListingCoverService', () => {
  it('stores a valid cover, points the listing at it, then deletes the replaced object', async () => {
    const { service, storage, listings } = build();
    await service.setCover(TENANT, file(png(1600, 600)), 4);
    expect(storage.upload).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        docType: 'clinic-cover',
        quota: 'exempt',
      }),
      expect.objectContaining({ name: 'clinic cover' }),
    );
    expect(listings.replaceCoverKey).toHaveBeenCalledWith(TENANT, NEW_KEY, 4);
    expect(storage.deleteObject).toHaveBeenCalledWith(OLD_KEY, TENANT);
    const order = [
      storage.upload.mock.invocationCallOrder[0],
      listings.replaceCoverKey.mock.invocationCallOrder[0],
      storage.deleteObject.mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it.each([
    ['no file', undefined],
    ['SVG', file(Buffer.from('<svg/>'), 'image/svg+xml', 'c.svg')],
    ['a PNG name over JPEG bytes', file(png(1600, 600), 'image/jpeg', 'c.jpg')],
    ['too narrow', file(png(800, 600))],
    ['too short', file(png(1600, 200))],
    ['too large an edge', file(png(7000, 900))],
    ['over 3 MB', { ...file(png(1600, 600)), size: 3 * 1024 * 1024 + 1 }],
  ])('refuses %s before anything is stored', async (_n, f) => {
    const { service, storage, listings } = build();
    await expect(
      codeOf(service.setCover(TENANT, f as CoverFile)),
    ).resolves.toBe(ErrorCode.BAD_REQUEST);
    expect(storage.upload).not.toHaveBeenCalled();
    expect(listings.replaceCoverKey).not.toHaveBeenCalled();
  });

  it('discards the new object and keeps the old one when the listing write fails (e.g. stale version)', async () => {
    const { service, storage, listings } = build();
    listings.replaceCoverKey.mockRejectedValue(
      new AppError(ErrorCode.STALE_LISTING),
    );
    await expect(
      codeOf(service.setCover(TENANT, file(png(1600, 600)), 1)),
    ).resolves.toBe(ErrorCode.STALE_LISTING);
    expect(storage.discardOrphan).toHaveBeenCalledWith(NEW_KEY, TENANT);
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('removing clears the listing first, then deletes the object; nothing to delete when there was none', async () => {
    const withCover = build();
    await withCover.service.clearCover(TENANT);
    expect(withCover.listings.replaceCoverKey).toHaveBeenCalledWith(
      TENANT,
      null,
      undefined,
    );
    expect(withCover.storage.deleteObject).toHaveBeenCalledWith(
      OLD_KEY,
      TENANT,
    );

    const without = build(null);
    await without.service.clearCover(TENANT);
    expect(without.storage.deleteObject).not.toHaveBeenCalled();
  });

  it('a failed delete of the replaced object does not fail the upload', async () => {
    const { service, storage } = build();
    storage.deleteObject.mockRejectedValue(new Error('s3 down'));
    await expect(
      service.setCover(TENANT, file(png(1600, 600))),
    ).resolves.toEqual({ coverVersion: 'bbbb' });
  });
});

describe('cover key and URL helpers', () => {
  it('accepts only keys in the clinic’s own cover folder', () => {
    expect(isStoredCoverKey(OLD_KEY, TENANT)).toBe(true);
    expect(isStoredCoverKey(`${TENANT}/clinic_logo/a.png`, TENANT)).toBe(false);
    expect(isStoredCoverKey(`other/clinic_cover/a.png`, TENANT)).toBe(false);
    expect(
      isStoredCoverKey(`${TENANT}/clinic_cover/../national_id/a.png`, TENANT),
    ).toBe(false);
    expect(isStoredCoverKey(null, TENANT)).toBe(false);
  });

  it('builds a versioned public URL and never exposes the key', () => {
    expect(publicClinicCoverUrl(TENANT, OLD_KEY)).toBe(
      `/api/v1/public/discovery/clinics/${TENANT}/cover?v=aaaa`,
    );
    expect(
      publicClinicCoverUrl(TENANT, 'https://cdn.example/x.png'),
    ).toBeNull();
  });

  it('reads ?version= only as a positive integer', () => {
    expect(parseListingVersion('7')).toBe(7);
    for (const v of [
      undefined,
      '',
      '0',
      '-1',
      '1.5',
      'abc',
      '1e3',
      '9999999999',
    ]) {
      expect(parseListingVersion(v)).toBeUndefined();
    }
  });
});

describe('PublicDiscoveryService.resolveClinicCoverSource', () => {
  const build = (rows: unknown[]) => {
    const query = jest.fn().mockResolvedValue(rows);
    return {
      service: new PublicDiscoveryService({ query } as never, {} as never),
      query,
    };
  };

  it('returns tenant + key for an eligible clinic with an APPROVED listing and a stored cover', async () => {
    const { service } = build([{ id: TENANT, cover_storage_key: OLD_KEY }]);
    await expect(service.resolveClinicCoverSource(TENANT)).resolves.toEqual({
      tenantId: TENANT,
      storageKey: OLD_KEY,
    });
  });

  it.each([
    ['unknown / ineligible / unapproved clinic', []],
    ['no cover', [{ id: TENANT, cover_storage_key: null }]],
    [
      'key outside the cover folder',
      [{ id: TENANT, cover_storage_key: `${TENANT}/national_id/x.png` }],
    ],
  ])('returns null for %s (one indistinguishable 404)', async (_n, rows) => {
    await expect(
      build(rows as unknown[]).service.resolveClinicCoverSource(TENANT),
    ).resolves.toBeNull();
  });

  it('requires an APPROVED listing and re-checks eligibility in SQL; accepts a slug', async () => {
    const { service, query } = build([]);
    await service.resolveClinicCoverSource('noor-dental');
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/mpl\.status = 'APPROVED'/);
    expect(sql).toMatch(/approval_status = 'APPROVED'/);
    expect(sql).toMatch(/public_booking_enabled, false\) = true/);
    expect(sql).toMatch(/t\.slug = \$1/);
    expect(params).toEqual(['noor-dental']);
  });
});
