import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { CustomerFile } from '../../entities/CRM/CustomerFile';
import { Customer } from '../../entities/CRM/Customer';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { User } from '../../entities/Auth&RBAC/User';
import { AppError, ErrorCode } from '../../common/errors';

import { CustomerService } from './customer.service';
import { PaginationQueryDto } from './dto/pagination-query.dto';
import { StoragePurgeService } from '../storage/storage-purge.service';
import { StorageService } from '../storage/storage.service';

/** Path segment under the tenant's S3 prefix — see `StorageService.upload`. */
const CUSTOMER_FILE_DOC_TYPE = 'customer-file';

/** Raw upload bytes + metadata, as received from `FileInterceptor`. */
export interface UploadCustomerFileInput {
  originalName: string;
  mimeType: string;
  size: number;
  buffer: Buffer;
  /** Optional display-name override; defaults to the sanitized original name. */
  fileName?: string;
}

/**
 * Customer files (1:N) — METADATA ONLY. The binary lives in private Amazon
 * S3 storage (via the shared `StorageService`, same allow-list/magic-byte/size
 * validation as staff avatars and verification documents); this table stores
 * the object key + display metadata + uploader.
 *
 * Tenant-scoped via the `tenant` relation; the parent customer is verified
 * tenant-owned first.
 */
@Injectable()
export class CustomerFileService {
  constructor(
    @InjectRepository(CustomerFile)
    private readonly files: Repository<CustomerFile>,
    private readonly customers: CustomerService,
    private readonly storage: StorageService,
    private readonly purge: StoragePurgeService,
  ) {}

  async upload(
    tenantId: string,
    customerId: string,
    input: UploadCustomerFileInput,
    userId?: string,
  ): Promise<CustomerFile> {
    await this.customers.findOneOrThrow(tenantId, customerId);

    const stored = await this.storage.upload({
      tenantId,
      docType: CUSTOMER_FILE_DOC_TYPE,
      originalName: input.originalName,
      mimeType: input.mimeType,
      size: input.size,
      buffer: input.buffer,
    });

    let file: CustomerFile;
    try {
      file = await this.files.save(
        this.files.create({
          customer: { id: customerId } as Customer,
          tenant: { id: tenantId } as Tenant,
          uploaded_by: userId ? ({ id: userId } as User) : undefined,
          file_name: input.fileName?.trim() || stored.filename,
          file_type: stored.mimeType,
          storage_key: stored.storageKey,
        }),
      );
    } catch (err) {
      // No row references the object, so nothing could ever find or delete it.
      await this.storage.discardOrphan(stored.storageKey, tenantId);
      throw err;
    }
    return this.withResolvedUrl(file, tenantId);
  }

  /**
   * Removes the file from the app and queues the permanent S3 purge.
   *
   * The database row and the purge REQUEST commit in one transaction: either the file is gone from the
   * app AND its purge is durably queued, or nothing changed (the caller can simply retry). The S3 work
   * itself is done by the worker (`StoragePurgeProcessor`, every version + delete marker), so the API
   * role needs no `s3:DeleteObjectVersion` - P2-05. Once this returns the document can no longer be
   * reached through the app (no row, no signed URL); the bytes disappear when the worker confirms,
   * normally within seconds, and a stuck purge is logged as `ORPHANED_OBJECT` by the worker.
   */
  async remove(
    tenantId: string,
    customerId: string,
    fileId: string,
    actorId?: string,
  ) {
    const file = await this.findOwned(tenantId, customerId, fileId);
    await this.files.manager.transaction(async (m) => {
      await m.remove(file);
      if (file.storage_key) {
        await this.purge.requestObjectPurge(
          {
            key: file.storage_key,
            tenantId,
            reason: 'customer_file_delete',
            actorId,
          },
          m,
        );
      }
    });
    return {
      id: fileId,
      deleted: true,
      storage: file.storage_key ? 'purge_queued' : 'none',
    };
  }

  async list(
    tenantId: string,
    customerId: string,
    query: PaginationQueryDto,
  ) {
    await this.customers.findReadableOrThrow(tenantId, customerId);
    const [data, total] = await this.files.findAndCount({
      where: { customer: { id: customerId }, tenant: { id: tenantId } },
      relations: { uploaded_by: true },
      order: { created_at: 'DESC' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });
    await Promise.all(data.map((file) => this.withResolvedUrl(file, tenantId)));
    return { data, total, page: query.page, limit: query.limit };
  }

  /** File metadata (the "download" payload — there is no binary here). */
  async getMetadata(
    tenantId: string,
    customerId: string,
    fileId: string,
  ): Promise<CustomerFile> {
    // Own-patient confinement for a doctor (a no-op for everyone else).
    await this.customers.findReadableOrThrow(tenantId, customerId);
    const file = await this.findOwned(tenantId, customerId, fileId);
    return this.withResolvedUrl(file, tenantId);
  }

  /**
   * Raw load — no URL resolution. `withResolvedUrl` mutates `file_url` into a
   * presentation-only signed URL; `remove` only needs the real `storage_key`
   * and must never generate (and discard) a signed URL just to delete the row.
   */
  private async findOwned(
    tenantId: string,
    customerId: string,
    fileId: string,
  ): Promise<CustomerFile> {
    const file = await this.files.findOne({
      where: { id: fileId, customer: { id: customerId }, tenant: { id: tenantId } },
      relations: { uploaded_by: true },
    });
    if (!file) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'File not found' });
    }
    return file;
  }

  private async withResolvedUrl<T extends CustomerFile>(file: T, tenantId: string): Promise<T> {
    if (file.storage_key) {
      file.file_url = await this.storage.getSignedDownloadUrl(file.storage_key, tenantId);
    }
    return file;
  }
}
