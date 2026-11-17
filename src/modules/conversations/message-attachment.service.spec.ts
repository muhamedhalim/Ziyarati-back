import { MessageAttachmentService } from './message-attachment.service';
import { ErrorCode } from '../../common/errors';

/**
 * A message attachment may only point at an external http(s) URL or at message
 * media already in the private bucket. Pointing it at any other stored object
 * would let a user holding only `attachments.manage` + `messages.read` obtain a
 * signed link to patient files, verification documents or exports, skipping the
 * permission and the read log of the feature that owns them.
 */
describe('MessageAttachmentService — storage key boundary', () => {
  const TENANT = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const OTHER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const mediaKey = `${TENANT}/whatsapp_image/x.jpg`;
  const patientFileKey = `${TENANT}/customer_file/x.pdf`;

  function setup() {
    const attachments = {
      create: jest.fn((x) => x),
      save: jest.fn(async (x) => ({ id: 'att-1', ...x })),
      findOne: jest.fn(),
    };
    const messages = { exists: jest.fn().mockResolvedValue(true) };
    const storage = {
      isConfigured: jest.fn().mockReturnValue(true),
      isKeyInDocTypeFamily: jest.fn(
        // Mirrors StorageService.isKeyInDocTypeFamily: tenant prefix, family, no traversal.
        (key: string, tenantId: string, family: string) =>
          !key.includes('..') && key.startsWith(`${tenantId}/${family}_`),
      ),
      getSignedDownloadUrl: jest.fn().mockResolvedValue('https://s3/signed'),
      signedUrlTtlSeconds: 300,
    };
    const service = new MessageAttachmentService(
      attachments as never,
      messages as never,
      storage as never,
    );
    return { service, attachments, storage };
  }

  describe('add', () => {
    it('accepts an external http(s) URL', async () => {
      const { service, attachments } = setup();
      await service.add(TENANT, 'm1', {
        fileUrl: 'https://cdn.example.com/a.jpg',
      });
      expect(attachments.save).toHaveBeenCalledTimes(1);
    });

    it('accepts message media already stored for this clinic', async () => {
      const { service, attachments } = setup();
      await service.add(TENANT, 'm1', { fileUrl: mediaKey });
      expect(attachments.save).toHaveBeenCalledTimes(1);
    });

    it('accepts metadata without a location', async () => {
      const { service, attachments } = setup();
      await service.add(TENANT, 'm1', { fileName: 'note.txt' });
      expect(attachments.save).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a patient file', patientFileKey],
      ["another clinic's media", `${OTHER}/whatsapp_image/x.jpg`],
      ['a verification document', `${TENANT}/commercial_registration/x.pdf`],
      [
        'a traversal out of media',
        `${TENANT}/whatsapp_image/../customer_file/x.pdf`,
      ],
    ])(
      'refuses a key pointing at %s and stores nothing',
      async (_l, fileUrl) => {
        const { service, attachments } = setup();
        await expect(
          service.add(TENANT, 'm1', { fileUrl }),
        ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
        expect(attachments.save).not.toHaveBeenCalled();
      },
    );
  });

  describe('downloadAccess', () => {
    const row = (file_url: string) => ({
      id: 'att-1',
      file_url,
      file_name: 'f',
      file_type: 'image/jpeg',
    });

    it('signs message media', async () => {
      const { service, attachments, storage } = setup();
      attachments.findOne.mockResolvedValue(row(mediaKey));
      const res = await service.downloadAccess(TENANT, 'att-1');
      expect(res.url).toBe('https://s3/signed');
      expect(storage.getSignedDownloadUrl).toHaveBeenCalledWith(
        mediaKey,
        TENANT,
      );
    });

    it("NEVER signs a key into another feature's files, even if a legacy row holds one", async () => {
      const { service, attachments, storage } = setup();
      attachments.findOne.mockResolvedValue(row(patientFileKey));
      const res = await service.downloadAccess(TENANT, 'att-1');
      expect(res.url).toBeNull();
      expect(storage.getSignedDownloadUrl).not.toHaveBeenCalled();
    });

    it('returns an external URL as-is', async () => {
      const { service, attachments } = setup();
      attachments.findOne.mockResolvedValue(
        row('https://cdn.example.com/a.jpg'),
      );
      const res = await service.downloadAccess(TENANT, 'att-1');
      expect(res.url).toBe('https://cdn.example.com/a.jpg');
    });
  });
});
