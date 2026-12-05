import { UploadsController } from './uploads.controller';

/** POST /uploads writes the object, then the audit row. */
describe('UploadsController.upload — object and audit row stay consistent', () => {
  const TENANT = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const stored = {
    storageKey: `${TENANT}/commercial_registration/x.pdf`,
    filename: 'cr.pdf',
    mimeType: 'application/pdf',
    size: 8,
    sha256: 'abc',
  };
  const file = {
    originalname: 'cr.pdf',
    mimetype: 'application/pdf',
    size: 8,
    buffer: Buffer.from('%PDF-1.4'),
  };
  const dto = { docType: 'commercial_registration' } as any;

  function setup() {
    const storage = {
      upload: jest.fn().mockResolvedValue(stored),
      discardOrphan: jest.fn().mockResolvedValue(undefined),
    };
    const ctx = {
      requireTenantId: () => TENANT,
      getUser: () => ({ roles: ['OWNER'] }),
    };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const controller = new UploadsController(
      storage as any,
      ctx as any,
      audit as any,
    );
    return { controller, storage, audit };
  }

  it('returns the stored object and keeps it when the audit row is written', async () => {
    const { controller, storage, audit } = setup();

    await expect(
      controller.upload(file, dto, 'user-1', '203.0.113.9', 'jest'),
    ).resolves.toEqual(stored);

    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(storage.discardOrphan).not.toHaveBeenCalled();
  });

  it('removes the object when the audit row cannot be written, and rethrows the original error', async () => {
    const { controller, storage, audit } = setup();
    audit.record.mockRejectedValue(new Error('audit db down'));

    await expect(
      controller.upload(file, dto, 'user-1', '203.0.113.9', 'jest'),
    ).rejects.toThrow('audit db down');

    expect(storage.discardOrphan).toHaveBeenCalledWith(
      stored.storageKey,
      TENANT,
    );
  });

  it('rejects a request without a file before touching storage', async () => {
    const { controller, storage } = setup();

    await expect(
      controller.upload(undefined, dto, 'user-1', '203.0.113.9', 'jest'),
    ).rejects.toMatchObject({ message: expect.stringContaining('No file') });

    expect(storage.upload).not.toHaveBeenCalled();
  });
});

/**
 * F-43: the generic gateway authorises by role + tenant prefix only, so it must be confined to
 * the object kinds it is the access path for. Module-owned kinds are 404 here (never 403), so the
 * response cannot confirm an object exists.
 */
describe('UploadsController - generic gateway is confined to its own docTypes (F-43)', () => {
  const TENANT = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const key = (segment: string) =>
    `${TENANT}/${segment}/00000000-0000-0000-0000-000000000000.pdf`;

  function setup(opts: { superAdmin?: boolean } = {}) {
    const storage = {
      upload: jest
        .fn()
        .mockResolvedValue({ storageKey: key('commercial_registration') }),
      discardOrphan: jest.fn().mockResolvedValue(undefined),
      getSignedDownloadUrl: jest
        .fn()
        .mockResolvedValue('https://signed.test/x'),
      deleteObject: jest.fn().mockResolvedValue(undefined),
      signedUrlTtlSeconds: 300,
    };
    const ctx = {
      requireTenantId: () => TENANT,
      isSuperAdmin: () => opts.superAdmin === true,
      getUser: () => ({ roles: [opts.superAdmin ? 'SUPER_ADMIN' : 'OWNER'] }),
    };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const controller = new UploadsController(
      storage as any,
      ctx as any,
      audit as any,
    );
    return { controller, storage, audit };
  }

  const MODULE_OWNED = [
    'customer_file',
    'exports',
    'ai_training',
    'clinic_logo',
    'clinic_cover',
    'invoices',
    'clinical_attachment',
  ];
  const GENERIC = [
    'commercial_registration',
    'national_id',
    'license',
    'vat_certificate',
    'medical_liability_insurance',
    'staff_avatar',
    'support_ticket',
  ];

  it.each(MODULE_OWNED)(
    'signed-url refuses a %s key for a tenant caller (404) without signing',
    async (segment) => {
      const { controller, storage, audit } = setup();
      await expect(
        controller.signedUrl(
          { key: key(segment) } as any,
          'u1',
          '203.0.113.9',
          'jest',
        ),
      ).rejects.toMatchObject({ message: 'Object not found' });
      expect(storage.getSignedDownloadUrl).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    },
  );

  it.each(GENERIC)(
    'signed-url still signs a %s key for a tenant caller',
    async (segment) => {
      const { controller, storage } = setup();
      await expect(
        controller.signedUrl(
          { key: key(segment) } as any,
          'u1',
          '203.0.113.9',
          'jest',
        ),
      ).resolves.toMatchObject({ url: 'https://signed.test/x' });
      expect(storage.getSignedDownloadUrl).toHaveBeenCalledWith(
        key(segment),
        TENANT,
      );
    },
  );

  it.each(['', 'nosegment', `${TENANT}/only-two`, `${TENANT}//x.pdf`])(
    'signed-url refuses a malformed key %p',
    async (bad) => {
      const { controller, storage } = setup();
      await expect(
        controller.signedUrl({ key: bad } as any, 'u1', '203.0.113.9', 'jest'),
      ).rejects.toMatchObject({ message: 'Object not found' });
      expect(storage.getSignedDownloadUrl).not.toHaveBeenCalled();
    },
  );

  it('super-admin keeps access to any key (unchanged behaviour)', async () => {
    const { controller, storage } = setup({ superAdmin: true });
    await expect(
      controller.signedUrl(
        { key: key('customer_file') } as any,
        'sa',
        '203.0.113.9',
        'jest',
      ),
    ).resolves.toMatchObject({ url: 'https://signed.test/x' });
    expect(storage.getSignedDownloadUrl).toHaveBeenCalledTimes(1);
  });

  it.each(MODULE_OWNED)(
    'delete refuses a %s key (404) without deleting',
    async (segment) => {
      const { controller, storage, audit } = setup();
      await expect(
        controller.remove(
          { key: key(segment) } as any,
          'u1',
          '203.0.113.9',
          'jest',
        ),
      ).rejects.toMatchObject({ message: 'Object not found' });
      expect(storage.deleteObject).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    },
  );

  it.each(GENERIC)('delete still removes a %s key', async (segment) => {
    const { controller, storage } = setup();
    await expect(
      controller.remove(
        { key: key(segment) } as any,
        'u1',
        '203.0.113.9',
        'jest',
      ),
    ).resolves.toEqual({ deleted: true });
    expect(storage.deleteObject).toHaveBeenCalledWith(key(segment), TENANT);
  });

  const file = {
    originalname: 'a.pdf',
    mimetype: 'application/pdf',
    size: 8,
    buffer: Buffer.from('%PDF-1.4'),
  };

  it.each(MODULE_OWNED)(
    'upload refuses docType %s (400) before touching storage',
    async (docType) => {
      const { controller, storage } = setup();
      await expect(
        controller.upload(
          file,
          { docType } as any,
          'u1',
          '203.0.113.9',
          'jest',
        ),
      ).rejects.toMatchObject({
        message: expect.stringContaining('Unsupported docType'),
      });
      expect(storage.upload).not.toHaveBeenCalled();
    },
  );

  it.each(['staff-avatar', 'support_ticket', 'Commercial Registration'])(
    'upload accepts docType %p (any casing/separator that slugs to an allowed segment)',
    async (docType) => {
      const { controller, storage } = setup();
      await controller.upload(
        file,
        { docType } as any,
        'u1',
        '203.0.113.9',
        'jest',
      );
      expect(storage.upload).toHaveBeenCalledTimes(1);
    },
  );
});
