import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { Readable } from 'stream';

import { TenantController } from './tenant.controller';
import { TenantSettingsViewService } from './tenant-settings-view.service';
import { TenantSpecialtiesService } from './tenant-specialties.service';
import { TenantService } from './tenant.service';
import { TenantVerificationService } from './tenant-verification.service';
import { TenantTargetsService } from './tenant-targets.service';
import { TenantLogoService } from './tenant-logo.service';
import { StorageService } from '../storage/storage.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { UploadRateLimitGuard } from '../../common/throttler/upload-rate-limit.guard';
import { PublicDiscoveryController } from '../public-discovery/public-discovery.controller';
import { PublicReviewsService } from '../public-discovery/public-reviews.service';
import { PublicDiscoveryService } from '../public-discovery/public-discovery.service';

const TENANT = '11111111-1111-4111-8111-111111111111';

function png(w: number, h: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

describe('clinic logo over HTTP (real multer, real controller)', () => {
  let app: INestApplication;
  const tenantRow = { id: TENANT, logo_url: null as string | null };
  const repo = {
    findOne: jest.fn(async () => tenantRow),
    save: jest.fn(async (t) => t),
  };
  const storage = {
    upload: jest.fn(async () => ({
      storageKey: `${TENANT}/clinic_logo/v1.png`,
    })),
    deleteObject: jest.fn(async () => undefined),
    discardOrphan: jest.fn(async () => undefined),
    getObjectStream: jest.fn(async () => ({
      body: Readable.from([png(100, 100)]),
      contentType: 'image/png',
      contentLength: 33,
    })),
  };
  const discovery = { resolveClinicLogoSource: jest.fn() };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [TenantController, PublicDiscoveryController],
      providers: [
        { provide: TenantService, useValue: {} },
        { provide: TenantVerificationService, useValue: {} },
        { provide: TenantTargetsService, useValue: {} },
        { provide: TenantSettingsViewService, useValue: {} },
        { provide: TenantSpecialtiesService, useValue: {} },
        {
          provide: TenantContextService,
          useValue: { requireTenantId: () => TENANT },
        },
        {
          provide: TenantLogoService,
          useFactory: () =>
            new TenantLogoService(repo as never, storage as never),
        },
        { provide: StorageService, useValue: storage },
        { provide: PublicDiscoveryService, useValue: discovery },
        { provide: PublicReviewsService, useValue: {} },
      ],
    })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(UploadRateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    tenantRow.logo_url = null;
    jest.clearAllMocks();
  });

  it('PUT /tenants/me/logo accepts a valid PNG and stores it under the caller tenant', async () => {
    const res = await request(app.getHttpServer())
      .put('/tenants/me/logo')
      .attach('file', png(256, 256), {
        filename: 'logo.png',
        contentType: 'image/png',
      });
    expect(res.status).toBe(200);
    expect(storage.upload).toHaveBeenCalledTimes(1);
    expect(tenantRow.logo_url).toBe(`${TENANT}/clinic_logo/v1.png`);
  });

  it('PUT rejects a PDF, a spoofed PNG and an over-size file with 400 and never stores', async () => {
    const http = () => request(app.getHttpServer()).put('/tenants/me/logo');
    expect(
      (
        await http().attach('file', Buffer.from('%PDF-1.4 xxxxxxxxxxxxxxxx'), {
          filename: 'a.pdf',
          contentType: 'application/pdf',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await http().attach('file', Buffer.alloc(100, 7), {
          filename: 'a.png',
          contentType: 'image/png',
        })
      ).status,
    ).toBe(400);
    const big = Buffer.concat([png(256, 256), Buffer.alloc(3 * 1024 * 1024)]);
    expect(
      (
        await http().attach('file', big, {
          filename: 'a.png',
          contentType: 'image/png',
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await http()).status).toBe(400);
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it('DELETE /tenants/me/logo clears the logo and removes the object', async () => {
    tenantRow.logo_url = `${TENANT}/clinic_logo/old.png`;
    const res = await request(app.getHttpServer()).delete('/tenants/me/logo');
    expect(res.status).toBe(200);
    expect(tenantRow.logo_url).toBeNull();
    expect(storage.deleteObject).toHaveBeenCalledWith(
      `${TENANT}/clinic_logo/old.png`,
      TENANT,
    );
  });

  it('GET /tenants/me/logo streams the caller own logo; 404 when none', async () => {
    expect(
      (await request(app.getHttpServer()).get('/tenants/me/logo')).status,
    ).toBe(404);
    tenantRow.logo_url = `${TENANT}/clinic_logo/v1.png`;
    const ok = await request(app.getHttpServer()).get('/tenants/me/logo');
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toContain('image/png');
    expect(ok.headers['cache-control']).toContain('private');
    expect(storage.getObjectStream).toHaveBeenCalledWith(
      `${TENANT}/clinic_logo/v1.png`,
      TENANT,
    );
  });

  it('public proxy streams the image with immutable caching for a versioned URL', async () => {
    discovery.resolveClinicLogoSource.mockResolvedValue({
      tenantId: TENANT,
      storageKey: `${TENANT}/clinic_logo/v1.png`,
    });
    const res = await request(app.getHttpServer()).get(
      `/public/discovery/clinics/${TENANT}/logo?v=v1`,
    );
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('immutable');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(JSON.stringify(res.headers)).not.toMatch(/amazonaws|X-Amz/i);
  });

  it('public proxy: unversioned request gets a short cache; unknown/ineligible clinic is 404', async () => {
    discovery.resolveClinicLogoSource.mockResolvedValue({
      tenantId: TENANT,
      storageKey: `${TENANT}/clinic_logo/v1.png`,
    });
    const res = await request(app.getHttpServer()).get(
      `/public/discovery/clinics/${TENANT}/logo`,
    );
    expect(res.headers['cache-control']).toContain('max-age=60');
    discovery.resolveClinicLogoSource.mockResolvedValue(null);
    expect(
      (
        await request(app.getHttpServer()).get(
          '/public/discovery/clinics/nope/logo',
        )
      ).status,
    ).toBe(404);
  });

  it('public proxy refuses to serve a non-image object', async () => {
    discovery.resolveClinicLogoSource.mockResolvedValue({
      tenantId: TENANT,
      storageKey: `${TENANT}/clinic_logo/v1.png`,
    });
    storage.getObjectStream.mockResolvedValueOnce({
      body: Readable.from(['x']),
      contentType: 'application/pdf',
      contentLength: 1,
    });
    expect(
      (
        await request(app.getHttpServer()).get(
          `/public/discovery/clinics/${TENANT}/logo`,
        )
      ).status,
    ).toBe(404);
  });
});
