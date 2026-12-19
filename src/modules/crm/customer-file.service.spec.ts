import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { CustomerFileService } from './customer-file.service';
import { CustomerService } from './customer.service';
import { StoragePurgeService } from '../storage/storage-purge.service';
import { StorageService } from '../storage/storage.service';
import { CustomerFile } from '../../entities/CRM/CustomerFile';
import { ErrorCode } from '../../common/errors';
import { createMockRepository, MockRepository } from '../../../test/utils/mock-factories';

const TENANT = 't1';
const CUSTOMER = 'c1';

describe('CustomerFileService', () => {
  let service: CustomerFileService;
  let files: MockRepository;
  let customers: { findOneOrThrow: jest.Mock; findReadableOrThrow: jest.Mock };
  let storage: {
    upload: jest.Mock;
    getSignedDownloadUrl: jest.Mock;
    purgeObject: jest.Mock;
    discardOrphan: jest.Mock;
  };
  let purge: { requestObjectPurge: jest.Mock };
  /** The transaction manager handed to the callback; `remove` records what was done inside it. */
  let txManager: { remove: jest.Mock };
  let txOrder: string[];

  const uploadInput = {
    originalName: 'lab-result.pdf',
    mimeType: 'application/pdf',
    size: 1024,
    buffer: Buffer.from('%PDF-1.4'),
  };

  beforeEach(async () => {
    files = createMockRepository();
    txOrder = [];
    txManager = { remove: jest.fn(async () => { txOrder.push('row-removed'); }) };
    purge = { requestObjectPurge: jest.fn(async () => { txOrder.push('purge-requested'); }) };
    (files as any).manager = {
      transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => cb(txManager)),
    };
    customers = {
      findOneOrThrow: jest.fn().mockResolvedValue({ id: CUSTOMER }),
      findReadableOrThrow: jest.fn().mockResolvedValue({ id: CUSTOMER }),
    };
    storage = {
      upload: jest.fn().mockResolvedValue({
        storageKey: `${TENANT}/customer-file/x.pdf`,
        filename: 'lab-result.pdf',
        mimeType: 'application/pdf',
        size: 1024,
        sha256: 'deadbeef',
      }),
      getSignedDownloadUrl: jest.fn().mockResolvedValue('https://signed.example.com/file'),
      purgeObject: jest.fn().mockResolvedValue({ versionsRemoved: 1 }),
      discardOrphan: jest.fn().mockResolvedValue(undefined),
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        CustomerFileService,
        { provide: getRepositoryToken(CustomerFile), useValue: files },
        { provide: CustomerService, useValue: customers },
        { provide: StorageService, useValue: storage },
        { provide: StoragePurgeService, useValue: purge },
      ],
    }).compile();
    service = moduleRef.get(CustomerFileService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('upload', () => {
    it('streams the file through StorageService and stores the returned key', async () => {
      files.save.mockResolvedValueOnce({
        id: 'f1',
        storage_key: `${TENANT}/customer-file/x.pdf`,
      });

      await service.upload(TENANT, CUSTOMER, uploadInput, 'user-1');

      expect(storage.upload).toHaveBeenCalledWith({
        tenantId: TENANT,
        docType: 'customer-file',
        originalName: uploadInput.originalName,
        mimeType: uploadInput.mimeType,
        size: uploadInput.size,
        buffer: uploadInput.buffer,
      });
      const created = files.create.mock.calls[0][0];
      expect(created.uploaded_by).toEqual({ id: 'user-1' });
      expect(created.storage_key).toBe(`${TENANT}/customer-file/x.pdf`);
      expect(created.file_name).toBe('lab-result.pdf');
    });

    it('removes the just-written object when the row cannot be saved, and keeps the original error', async () => {
      files.save.mockRejectedValueOnce(new Error('db down'));

      await expect(service.upload(TENANT, CUSTOMER, uploadInput, 'user-1')).rejects.toThrow('db down');

      expect(storage.discardOrphan).toHaveBeenCalledWith(`${TENANT}/customer-file/x.pdf`, TENANT);
    });

    it('does not touch storage when the upload itself is refused', async () => {
      storage.upload.mockRejectedValueOnce(new Error('s3 down'));

      await expect(service.upload(TENANT, CUSTOMER, uploadInput, 'user-1')).rejects.toThrow('s3 down');

      expect(files.save).not.toHaveBeenCalled();
      expect(storage.discardOrphan).not.toHaveBeenCalled();
    });

    it('uses the provided fileName override instead of the original filename', async () => {
      files.save.mockResolvedValueOnce({ id: 'f1', storage_key: 'k' });

      await service.upload(
        TENANT,
        CUSTOMER,
        { ...uploadInput, fileName: 'Lab result — June' },
        'user-1',
      );

      const created = files.create.mock.calls[0][0];
      expect(created.file_name).toBe('Lab result — June');
    });

    it('resolves a signed URL for the newly-created file', async () => {
      files.save.mockResolvedValueOnce({
        id: 'f1',
        storage_key: `${TENANT}/customer-file/x.pdf`,
      });

      const result = await service.upload(TENANT, CUSTOMER, uploadInput, 'user-1');

      expect(storage.getSignedDownloadUrl).toHaveBeenCalledWith(
        `${TENANT}/customer-file/x.pdf`,
        TENANT,
      );
      expect(result.file_url).toBe('https://signed.example.com/file');
    });
  });

  describe('getMetadata', () => {
    it("checks the patient is readable by the caller (doctor own-patient scope) before loading the file", async () => {
      const refused = Object.assign(new Error('Customer not found'), { code: ErrorCode.NOT_FOUND });
      customers.findReadableOrThrow.mockRejectedValueOnce(refused);
      await expect(service.getMetadata(TENANT, CUSTOMER, 'f1')).rejects.toBe(refused);
      expect(customers.findReadableOrThrow).toHaveBeenCalledWith(TENANT, CUSTOMER);
      expect(files.findOne).not.toHaveBeenCalled();
    });

    it('the file list goes through the same read gate', async () => {
      const refused = Object.assign(new Error('Customer not found'), { code: ErrorCode.NOT_FOUND });
      customers.findReadableOrThrow.mockRejectedValueOnce(refused);
      await expect(service.list(TENANT, CUSTOMER, { page: 1, limit: 10 } as any)).rejects.toBe(refused);
    });

    it('throws for an unknown file', async () => {
      files.findOne.mockResolvedValueOnce(null);
      await expect(service.getMetadata(TENANT, CUSTOMER, 'x')).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });

    it('resolves a signed URL when a storage_key is present', async () => {
      files.findOne.mockResolvedValueOnce({ id: 'f1', storage_key: 'k1' });
      const result = await service.getMetadata(TENANT, CUSTOMER, 'f1');
      expect(storage.getSignedDownloadUrl).toHaveBeenCalledWith('k1', TENANT);
      expect(result.file_url).toBe('https://signed.example.com/file');
    });

    it('does not call storage when there is no storage_key (legacy row)', async () => {
      files.findOne.mockResolvedValueOnce({ id: 'f1', storage_key: null, file_url: 'https://legacy.example.com/x' });
      const result = await service.getMetadata(TENANT, CUSTOMER, 'f1');
      expect(storage.getSignedDownloadUrl).not.toHaveBeenCalled();
      expect(result.file_url).toBe('https://legacy.example.com/x');
    });
  });

  describe('remove', () => {
    it('removes the row and QUEUES the purge in the same transaction - it never touches S3', async () => {
      const row = { id: 'f1', storage_key: 'k1' };
      files.findOne.mockResolvedValueOnce(row);
      await expect(service.remove(TENANT, CUSTOMER, 'f1', 'user-1')).resolves.toEqual({
        id: 'f1',
        deleted: true,
        storage: 'purge_queued',
      });
      expect((files as any).manager.transaction).toHaveBeenCalledTimes(1);
      expect(txManager.remove).toHaveBeenCalledWith(row);
      expect(purge.requestObjectPurge).toHaveBeenCalledWith(
        { key: 'k1', tenantId: TENANT, reason: 'customer_file_delete', actorId: 'user-1' },
        txManager,
      );
      expect(txOrder).toEqual(['row-removed', 'purge-requested']);
      // The API role must not need version-delete rights for this flow.
      expect(storage.purgeObject).not.toHaveBeenCalled();
    });

    it('does not call storage.getSignedDownloadUrl while removing (raw load only)', async () => {
      files.findOne.mockResolvedValueOnce({ id: 'f1', storage_key: 'k1' });
      await service.remove(TENANT, CUSTOMER, 'f1');
      expect(storage.getSignedDownloadUrl).not.toHaveBeenCalled();
    });

    it('fails the whole delete when the purge request cannot be recorded, so nothing is half-removed', async () => {
      files.findOne.mockResolvedValueOnce({ id: 'f1', storage_key: 'k1' });
      purge.requestObjectPurge.mockRejectedValueOnce(new Error('db down'));
      // The transaction callback rejects -> the real manager rolls the row removal back.
      await expect(service.remove(TENANT, CUSTOMER, 'f1')).rejects.toThrow('db down');
    });

    it('skips the purge request for legacy rows with no storage_key', async () => {
      files.findOne.mockResolvedValueOnce({ id: 'f1', storage_key: null });
      await expect(service.remove(TENANT, CUSTOMER, 'f1')).resolves.toMatchObject({ storage: 'none' });
      expect(purge.requestObjectPurge).not.toHaveBeenCalled();
    });

    it('is tenant-scoped: a file of another tenant is not found and nothing is queued', async () => {
      files.findOne.mockResolvedValueOnce(null);
      await expect(service.remove('other-tenant', CUSTOMER, 'f1')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(purge.requestObjectPurge).not.toHaveBeenCalled();
      expect(txManager.remove).not.toHaveBeenCalled();
    });
  });

  describe('list', () => {
    it('lists files with pagination and resolves signed URLs', async () => {
      files.findAndCount.mockResolvedValueOnce([
        [{ id: 'f1', storage_key: 'k1' }, { id: 'f2', storage_key: null }],
        2,
      ]);
      const result = await service.list(TENANT, CUSTOMER, { page: 1, limit: 10 } as any);
      expect(result).toMatchObject({ total: 2 });
      expect(storage.getSignedDownloadUrl).toHaveBeenCalledTimes(1);
      expect(storage.getSignedDownloadUrl).toHaveBeenCalledWith('k1', TENANT);
    });
  });
});
