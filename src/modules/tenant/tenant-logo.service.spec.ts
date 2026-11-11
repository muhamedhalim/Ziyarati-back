import { TenantLogoService, type LogoFile } from './tenant-logo.service';
import {
  isStoredLogoKey,
  logoVersion,
  publicClinicLogoUrl,
} from './tenant-logo.util';
import { readImageSize } from '../storage/image-dimensions';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OLD_KEY = `${TENANT}/clinic_logo/aaaa.png`;
const NEW_KEY = `${TENANT}/clinic_logo/bbbb.png`;

function png(w: number, h: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}
function jpeg(w: number, h: number): Buffer {
  const b = Buffer.alloc(30);
  b.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08], 0);
  b.writeUInt16BE(h, 7);
  b.writeUInt16BE(w, 9);
  return b;
}
const file = (
  buffer: Buffer,
  mimetype = 'image/png',
  name = 'logo.png',
): LogoFile => ({
  originalname: name,
  mimetype,
  size: buffer.length,
  buffer,
});

function build(logo: string | null = OLD_KEY) {
  const tenant: { id: string; logo_url: string | null } = {
    id: TENANT,
    logo_url: logo,
  };
  const repo = {
    findOne: jest.fn().mockResolvedValue(tenant),
    save: jest.fn().mockImplementation((t) => Promise.resolve(t)),
  };
  const storage = {
    upload: jest.fn().mockResolvedValue({ storageKey: NEW_KEY }),
    deleteObject: jest.fn().mockResolvedValue(undefined),
    discardOrphan: jest.fn().mockResolvedValue(undefined),
  };
  const service = new TenantLogoService(repo as never, storage as never);
  return { service, repo, storage, tenant };
}

describe('readImageSize', () => {
  it('reads PNG and JPEG headers', () => {
    expect(readImageSize(png(300, 120), 'image/png')).toEqual({
      width: 300,
      height: 120,
    });
    expect(readImageSize(jpeg(640, 480), 'image/jpeg')).toEqual({
      width: 640,
      height: 480,
    });
  });
  it('returns null for garbage', () => {
    expect(readImageSize(Buffer.alloc(40), 'image/png')).toBeNull();
  });
});

describe('logo util', () => {
  it('recognises stored keys only', () => {
    expect(isStoredLogoKey(OLD_KEY)).toBe(true);
    expect(isStoredLogoKey('https://x.com/a.png')).toBe(false);
    expect(isStoredLogoKey(`${TENANT}/staff_avatar/a.jpg`)).toBe(false);
    expect(isStoredLogoKey(null)).toBe(false);
  });
  it('public url is a versioned proxy path and never the storage key', () => {
    const url = publicClinicLogoUrl(TENANT, NEW_KEY)!;
    expect(url).toBe(`/api/v1/public/discovery/clinics/${TENANT}/logo?v=bbbb`);
    expect(url).not.toContain('clinic_logo/');
    expect(logoVersion(NEW_KEY)).toBe('bbbb');
  });
  it('null -> null, legacy external URL passes through, foreign key -> null', () => {
    expect(publicClinicLogoUrl(TENANT, null)).toBeNull();
    expect(publicClinicLogoUrl(TENANT, 'https://x.com/a.png')).toBe(
      'https://x.com/a.png',
    );
    expect(publicClinicLogoUrl(TENANT, 'some/other/thing.pdf')).toBeNull();
  });
});

describe('TenantLogoService', () => {
  it('stores the logo under the caller tenant, saves the key, then deletes the previous object', async () => {
    const { service, storage, tenant } = build();
    await service.setLogo(TENANT, file(png(256, 256)));
    expect(storage.upload.mock.calls[0][0]).toMatchObject({
      tenantId: TENANT,
      docType: 'clinic-logo',
    });
    expect(tenant.logo_url).toBe(NEW_KEY);
    expect(storage.deleteObject).toHaveBeenCalledWith(OLD_KEY, TENANT);
  });

  it.each([
    ['unsupported type', file(png(256, 256), 'application/pdf', 'a.pdf')],
    ['svg', file(Buffer.from('<svg/>'.padEnd(40)), 'image/svg+xml', 'a.svg')],
    ['spoofed bytes', file(Buffer.alloc(40, 1), 'image/png')],
    ['too small', file(png(10, 10))],
    ['too large px', file(png(5000, 100))],
    ['over size cap', { ...file(png(256, 256)), size: 3 * 1024 * 1024 }],
  ])('rejects %s before touching storage or the DB', async (_n, f) => {
    const { service, storage, repo } = build();
    await expect(service.setLogo(TENANT, f)).rejects.toBeDefined();
    expect(storage.upload).not.toHaveBeenCalled();
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('rejects a missing file', async () => {
    const { service } = build();
    await expect(service.setLogo(TENANT, undefined)).rejects.toBeDefined();
  });

  it('keeps the existing logo and removes the new orphan when the DB save fails', async () => {
    const { service, storage, repo } = build();
    repo.save.mockRejectedValueOnce(new Error('db down'));
    await expect(service.setLogo(TENANT, file(png(256, 256)))).rejects.toThrow(
      'db down',
    );
    expect(storage.discardOrphan).toHaveBeenCalledWith(NEW_KEY, TENANT);
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('keeps the existing logo when the storage upload fails', async () => {
    const { service, storage, repo, tenant } = build();
    storage.upload.mockRejectedValueOnce(new Error('s3 down'));
    await expect(service.setLogo(TENANT, file(png(256, 256)))).rejects.toThrow(
      's3 down',
    );
    expect(repo.save).not.toHaveBeenCalled();
    expect(tenant.logo_url).toBe(OLD_KEY);
  });

  it('does not try to delete a legacy external URL on replace', async () => {
    const { service, storage } = build('https://old.example/logo.png');
    await service.setLogo(TENANT, file(jpeg(300, 300), 'image/jpeg', 'l.jpg'));
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('clearLogo nulls the column and deletes the object; no-op without a logo', async () => {
    const a = build();
    await a.service.clearLogo(TENANT);
    expect(a.tenant.logo_url).toBeNull();
    expect(a.storage.deleteObject).toHaveBeenCalledWith(OLD_KEY, TENANT);
    const b = build(null);
    await b.service.clearLogo(TENANT);
    expect(b.repo.save).not.toHaveBeenCalled();
  });

  it('every query is scoped to the supplied (caller) tenant id', async () => {
    const { service, repo } = build();
    await service.setLogo(TENANT, file(png(256, 256)));
    expect(repo.findOne).toHaveBeenCalledWith({ where: { id: TENANT } });
  });
});
