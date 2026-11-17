import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  GetObjectTaggingCommand,
  type GetObjectCommandOutput,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'node:crypto';

import { AppError, ErrorCode } from '../../common/errors';
import {
  StorageLedgerService,
  StorageQuotaMode,
} from './storage-ledger.service';
import { StoragePurgeService } from './storage-purge.service';
import {
  DEFAULT_SIGNED_URL_TTL_SECONDS,
  DOCUMENT_UPLOAD_POLICY,
  UploadPolicy,
  assertPolicyContent,
  docTypeSlug,
  extensionMatchesMimeForPolicy,
  policyAllowsMime,
  policyExtensionForMime,
  sha256Hex,
} from './storage.constants';

type MalwareScanMode = 'off' | 'block-infected' | 'require-clean';
/** Object tag GuardDuty Malware Protection for S3 writes after each scan. */
const MALWARE_SCAN_TAG = 'GuardDutyMalwareScanStatus';

export interface PutObjectInput {
  tenantId: string;
  /** Logical category — becomes the second path segment (sanitised). */
  docType: string;
  originalName: string;
  mimeType: string;
  size: number;
  buffer: Buffer;
  /**
   * SUB-09. `enforce` (default): refused when it would exceed the clinic's storage plan.
   * `exempt`: counted but never refused - for objects the system writes on the clinic's behalf
   * or that must succeed regardless of billing (see {@link StorageQuotaMode}).
   */
  quota?: StorageQuotaMode;
}

export interface StoredObject {
  storageKey: string;
  filename: string;
  mimeType: string;
  size: number;
  /** SHA-256 hex digest of the uploaded bytes (server-computed). */
  sha256: string;
}

/**
 * Private object-storage gateway (AWS SDK v3) backed by Amazon S3. No endpoint
 * and no static keys: credentials come from the SDK default chain, i.e. the
 * ECS task role in AWS. Bucket default encryption (SSE-KMS) applies, so
 * nothing here names a key.
 *
 * The bucket is PRIVATE: we store only object keys (never public URLs), and
 * reads are served through short-lived presigned GET URLs. The S3 client is
 * created lazily so the app boots fine in environments where storage is not
 * yet configured — only the upload/download/delete paths require it.
 *
 * Key layout: `<tenantId>/<docType>/<uuid>.<ext>`. The tenant prefix is the
 * tenant-isolation boundary — every read/delete asserts the caller owns the
 * prefix, so one clinic can never address another clinic's objects.
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private client: S3Client | null = null;

  private readonly bucket: string;
  private readonly region: string;
  private readonly signedUrlTtl: number;
  private readonly malwareScanMode: MalwareScanMode;

  constructor(
    config: ConfigService,
    /**
     * Where purge REQUESTS go (P2-05). Optional so the many call sites that only sign/read/upload need no
     * database; without it `discardOrphan` can only log the leak.
     */
    @Optional() private readonly purgeQueue?: StoragePurgeService,
    /**
     * SUB-09: the per-tenant storage ledger. Optional like the purge queue, so callers that only sign
     * or read need no database; without it uploads are neither counted nor limited.
     */
    @Optional() private readonly ledger?: StorageLedgerService,
  ) {
    this.bucket = config.get<string>('S3_BUCKET') ?? '';
    this.region =
      config.get<string>('S3_REGION') || config.get<string>('AWS_REGION') || '';
    this.signedUrlTtl =
      config.get<number>('SIGNED_URL_EXPIRES_SECONDS') ??
      DEFAULT_SIGNED_URL_TTL_SECONDS;
    const mode = config.get<string>('MALWARE_SCAN_MODE');
    this.malwareScanMode =
      mode === 'block-infected' || mode === 'require-clean' ? mode : 'off';
  }

  /**
   * F-51 / R2-5: GuardDuty Malware Protection for S3 tags every new object with
   * `GuardDutyMalwareScanStatus`. Reads honour it so an infected upload is never handed out:
   *  - `off` (default): no check, no extra S3 call;
   *  - `block-infected`: refuse only `THREATS_FOUND`;
   *  - `require-clean`: refuse everything except `NO_THREATS_FOUND` (a not-yet-scanned object is
   *    unavailable for the few seconds the scan takes).
   * A refused object answers exactly like a missing one. If the tag cannot be read the read fails
   * closed (the API role needs `s3:GetObjectTagging` before the mode is switched on).
   */
  private async assertNotQuarantined(key: string): Promise<void> {
    if (this.malwareScanMode === 'off') return;
    let status: string | undefined;
    try {
      const out = await this.getClient().send(
        new GetObjectTaggingCommand({ Bucket: this.bucket, Key: key }),
      );
      status = out.TagSet?.find((t) => t.Key === MALWARE_SCAN_TAG)?.Value;
    } catch (err) {
      if ((err as { name?: string })?.name === 'NoSuchKey') {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Object not found',
        });
      }
      this.logger.error(
        `malware-scan tag unreadable for ${key}: ${(err as Error)?.message}`,
      );
      throw new AppError(ErrorCode.INTERNAL_ERROR, {
        message: 'Could not verify the file is safe to serve.',
        cause: err,
      });
    }
    const refuse =
      status === 'THREATS_FOUND' ||
      (this.malwareScanMode === 'require-clean' &&
        status !== 'NO_THREATS_FOUND');
    if (refuse) {
      this.logger.warn(
        `object refused by malware-scan policy (${status ?? 'not scanned'}): ${key}`,
      );
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Object not found' });
    }
  }

  /** Configured signed-URL lifetime (seconds). */
  get signedUrlTtlSeconds(): number {
    return this.signedUrlTtl;
  }

  /** Whether storage is configured. Routes guard on this for a clean 503. */
  isConfigured(): boolean {
    return Boolean(this.bucket && this.region);
  }

  private getClient(): S3Client {
    if (!this.isConfigured()) {
      // Deliberately NOT a 503 — the frontend redirects all 503s to the
      // maintenance page, which would mask a configuration error. A 500 with a
      // clear message surfaces the real cause to operators.
      throw new AppError(ErrorCode.INTERNAL_ERROR, {
        message:
          'File storage is not configured. Set S3_BUCKET and AWS_REGION (or S3_REGION).',
      });
    }
    if (!this.client) {
      // Default credential chain → ECS task role. No keys to leak.
      this.client = new S3Client({ region: this.region });
    }
    return this.client;
  }

  // ─────────────────────────── Key helpers ───────────────────────────────── //

  /** Lower-case slug safe for an object path segment. */
  private slug(value: string): string {
    return docTypeSlug(value);
  }

  /** Strip any path component + unsafe chars from a user-supplied filename. */
  sanitizeFilename(name: string): string {
    const base = name.split(/[\\/]/).pop() ?? name;
    const cleaned = base
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/_{2,}/g, '_');
    return cleaned.slice(0, 200) || 'file';
  }

  private buildKey(
    tenantId: string,
    docType: string,
    mimeType: string,
    policy: UploadPolicy = DOCUMENT_UPLOAD_POLICY,
  ): string {
    const ext = policyExtensionForMime(policy, mimeType);
    if (!ext) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `Unsupported file type "${mimeType}".`,
      });
    }
    // The tenant prefix is the isolation boundary — see assertKeyBelongsToTenant.
    return `${tenantId}/${this.slug(docType)}/${randomUUID()}.${ext}`;
  }

  /**
   * Tenant isolation gate. A non-super-admin caller may only address objects
   * under their own `<tenantId>/` prefix; anything else is treated as not found
   * so we never confirm the existence of another tenant's object.
   */
  assertKeyBelongsToTenant(key: string, tenantId: string): void {
    const traversal = key.includes('..') || key.startsWith('/');
    if (traversal || !key.startsWith(`${tenantId}/`)) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Object not found',
      });
    }
  }

  // ─────────────────────────── Operations ────────────────────────────────── //

  /**
   * Staff avatars are uploaded with docType `staff-avatar`, which `buildKey` slugs into this
   * path segment. An avatar key is bound to it so a staff edit cannot point the (public) avatar
   * proxy at, or have the replace-cleanup delete, some other object under the tenant prefix
   * (verification documents, patient files) - CR-37.
   */
  static readonly AVATAR_KEY_SEGMENT = 'staff_avatar';

  isAvatarKey(key: string, tenantId: string): boolean {
    return this.isKeyInDocType(key, tenantId, 'staff-avatar');
  }

  /** True when `key` sits under `<tenant>/<slug(docType)>/` - the segment `buildKey` gives that docType. */
  isKeyInDocType(key: string, tenantId: string, docType: string): boolean {
    return (
      !key.includes('..') &&
      key.startsWith(`${tenantId}/${this.slug(docType)}/`)
    );
  }

  /**
   * True when `key` sits under a docType FAMILY - every docType that begins with
   * `familyPrefix` (`whatsapp` covers `whatsapp-image`, `whatsapp-audio`, ...),
   * which `buildKey` slugs into `<tenant>/<prefix>_<kind>/`.
   */
  isKeyInDocTypeFamily(
    key: string,
    tenantId: string,
    familyPrefix: string,
  ): boolean {
    return (
      !key.includes('..') &&
      key.startsWith(`${tenantId}/${this.slug(familyPrefix)}_`)
    );
  }

  /** Tenant gate plus a docType binding. Foreign tenant -> 404, wrong docType -> 400. */
  assertKeyInDocType(key: string, tenantId: string, docType: string): void {
    this.assertKeyBelongsToTenant(key, tenantId);
    if (!this.isKeyInDocType(key, tenantId, docType)) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `Storage key is not a ${docType} upload.`,
      });
    }
  }

  /** Tenant gate plus the avatar-segment binding. Foreign tenant -> 404, wrong segment -> 400. */
  assertAvatarKey(key: string, tenantId: string): void {
    this.assertKeyBelongsToTenant(key, tenantId);
    if (!this.isAvatarKey(key, tenantId)) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'avatarStorageKey must be a key returned by an avatar upload.',
      });
    }
  }

  /**
   * Stores an object under the tenant's prefix.
   *
   * `policy` decides what the object is ALLOWED to be. It defaults to
   * DOCUMENT_UPLOAD_POLICY, so every existing caller (verification documents)
   * keeps exactly its previous behaviour — four formats, magic-byte verified,
   * extension must match. WhatsApp media passes WHATSAPP_MEDIA_UPLOAD_POLICY
   * instead of loosening the document rules for everyone. See the policy
   * docs in storage.constants.ts for why the two differ.
   */
  async upload(
    input: PutObjectInput,
    policy: UploadPolicy = DOCUMENT_UPLOAD_POLICY,
  ): Promise<StoredObject> {
    if (!policyAllowsMime(policy, input.mimeType)) {
      const allowed = policy.allowedTypes.map((t) => t.mime).join(', ');
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `Unsupported ${policy.name} type "${input.mimeType}". Allowed: ${allowed}.`,
      });
    }
    if (
      policy.requireExtensionMatch &&
      !extensionMatchesMimeForPolicy(input.originalName, input.mimeType, policy)
    ) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'File extension does not match its content type.',
      });
    }
    if (!input.buffer || input.buffer.length === 0) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Uploaded file is empty or corrupted.',
      });
    }
    // Defeat content-type spoofing & corruption: where we know the format's
    // signature the bytes must match it, under every policy.
    assertPolicyContent(input.buffer, input.mimeType, policy);

    const key = this.buildKey(
      input.tenantId,
      input.docType,
      input.mimeType,
      policy,
    );
    const sha256 = sha256Hex(input.buffer);
    // SUB-09: the size of what is stored is what the server holds, never what the
    // caller declared — every size recorded or checked downstream comes from here.
    const size = input.buffer.length;

    // SUB-09: hold the bytes BEFORE writing, under the clinic's lock, so concurrent uploads cannot
    // all pass on the same stale total; an over-limit upload is refused before anything is stored.
    await this.ledger?.reserve({
      tenantId: input.tenantId,
      key,
      size,
      docType: input.docType,
      sha256,
      quota: input.quota ?? 'enforce',
    });

    try {
      await this.getClient().send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: input.buffer,
          ContentType: input.mimeType,
          ContentLength: size,
          // Store the digest as object metadata for integrity checks / dedup.
          Metadata: { sha256 },
        }),
      );
    } catch (err) {
      // Nothing was stored: give the reserved bytes back. A failure to release is only logged - the
      // reservation sweep resolves it against the bucket - and never hides the real error.
      await this.ledger?.release(key).catch((releaseErr: unknown) => {
        this.logger.error(
          `LEDGER_RELEASE_FAILED ${key}: ${(releaseErr as Error)?.message}`,
        );
      });
      throw err;
    }
    await this.ledger?.confirm(key).catch((confirmErr: unknown) => {
      // The object IS stored and counted (RESERVED counts the same as LIVE); the sweep promotes it.
      this.logger.error(
        `LEDGER_CONFIRM_FAILED ${key}: ${(confirmErr as Error)?.message}`,
      );
    });

    return {
      storageKey: key,
      filename: this.sanitizeFilename(input.originalName),
      mimeType: input.mimeType,
      size,
      sha256,
    };
  }

  /** Presigned GET URL for a private object — never cache or persist this. */
  async getSignedDownloadUrl(
    key: string,
    tenantId: string,
    expiresIn: number = this.signedUrlTtl,
  ): Promise<string> {
    this.assertKeyBelongsToTenant(key, tenantId);
    await this.assertNotQuarantined(key);
    return getSignedUrl(
      this.getClient(),
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn },
    );
  }

  /**
   * The real size in bytes of an object this tenant owns, from storage itself
   * (SUB-09) — for callers that were handed a key plus a client-declared size and
   * must not trust the latter. Throws 404 when the object is not there.
   */
  async objectSize(key: string, tenantId: string): Promise<number> {
    this.assertKeyBelongsToTenant(key, tenantId);
    if (!(await this.objectExists(key))) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Stored file not found.',
      });
    }
    const head = await this.getClient().send(
      new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    return Number(head.ContentLength ?? 0);
  }

  async objectExists(key: string): Promise<boolean> {
    try {
      await this.getClient().send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return true;
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } })
        ?.$metadata?.httpStatusCode;
      // Only 404 means "not there". The task role holds s3:ListBucket, so S3 answers a
      // missing key with 404; a 403 is therefore an access fault (IAM, bucket policy or
      // KMS) and must not be reported to the user as "your file was not found".
      if (status === 404) return false;
      // Anything else (403, network, credentials) — surface, don't silently pass.
      this.logger.error(
        `headObject failed for ${key} (HTTP ${status ?? 'n/a'}): ${(err as Error)?.message}`,
      );
      throw new AppError(ErrorCode.INTERNAL_ERROR, {
        message: 'Could not verify the uploaded file in storage.',
        cause: err,
      });
    }
  }

  /**
   * Compensation for "object written, then the database write failed": asks for the object this
   * request just created (every version) to be removed so it is not left behind with nothing referencing
   * it. Best effort by design - it runs on an error path, so it never throws and never replaces the
   * original error.
   *
   * P2-05: this no longer deletes anything itself. The API task role is not meant to hold
   * `s3:DeleteObjectVersion`, so the request is written to the outbox and the WORKER purges it
   * (`StoragePurgeProcessor`). If the request cannot be recorded (e.g. the database that just failed is
   * still down) the leak is logged loudly with a greppable marker (key only).
   */
  async discardOrphan(key: string, tenantId: string): Promise<void> {
    try {
      if (!this.purgeQueue) {
        throw new Error('no purge queue is configured');
      }
      await this.purgeQueue.requestObjectPurge({
        key,
        tenantId,
        reason: 'orphan_upload',
      });
    } catch (err) {
      this.logger.error(
        `ORPHANED_OBJECT ${key}: could not queue the compensating purge: ${(err as Error)?.message}`,
      );
    }
  }

  /** Server-side private read used by trusted ingestion pipelines. */
  async downloadObject(
    key: string,
    tenantId: string,
    maxBytes: number,
  ): Promise<Buffer> {
    this.assertKeyBelongsToTenant(key, tenantId);
    // F-51: the indexing read is a read like any other; an unscanned or infected file is not parsed.
    await this.assertNotQuarantined(key);
    const head = await this.getClient().send(
      new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (
      (head.ContentLength ?? 0) <= 0 ||
      (head.ContentLength ?? 0) > maxBytes
    ) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Stored file is empty or exceeds the indexing size limit.',
      });
    }
    const result = await this.getClient().send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!result.Body)
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Stored file has no readable body.',
      });
    const bytes = await result.Body.transformToByteArray();
    if (bytes.byteLength > maxBytes) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Stored file exceeds the indexing size limit.',
      });
    }
    return Buffer.from(bytes);
  }

  async deleteObject(key: string, tenantId: string): Promise<void> {
    this.assertKeyBelongsToTenant(key, tenantId);
    await this.getClient().send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    await this.recordDeleted(key, tenantId);
  }

  /** SUB-09: the object is gone, so its bytes stop counting. Never fails the delete that already happened. */
  private async recordDeleted(key: string, tenantId: string): Promise<void> {
    await this.ledger?.recordDeleted(key, tenantId).catch((err: unknown) => {
      this.logger.error(
        `LEDGER_DELETE_FAILED ${key}: ${(err as Error)?.message} (the reconciliation job repairs it)`,
      );
    });
  }

  /**
   * WORKER / OPERATOR ONLY (P2-05). Needs `s3:ListBucketVersions` + `s3:DeleteObjectVersion`, which the API
   * task role should not hold. Request-path code must call `StoragePurgeService.requestObjectPurge`
   * instead; `storage-purge.boundary.spec.ts` fails the build if anything else calls this.
   *
   * Erases an object PERMANENTLY, including every stored version and delete
   * marker (residency plan P11).
   *
   * Plain `deleteObject` is not erasure on a versioned bucket: S3 only writes a
   * delete marker and every earlier version stays readable to anyone who can ask
   * for it by version id. The uploads bucket is versioned, so a patient's
   * document survives `deleteObject` in full. This lists the key's versions and
   * removes each one.
   *
   * A store that does not implement version listing answers the list call with
   * an error; such a bucket has no versions, so the fallback is the plain
   * delete — which IS permanent there.
   */
  async purgeObject(
    key: string,
    tenantId: string,
  ): Promise<{ versionsRemoved: number }> {
    this.assertKeyBelongsToTenant(key, tenantId);
    const removed = await this.purgeVersionedPrefix(key, true);
    if (removed === null) {
      await this.getClient().send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      await this.recordDeleted(key, tenantId);
      return { versionsRemoved: 1 };
    }
    await this.recordDeleted(key, tenantId);
    return { versionsRemoved: removed };
  }

  /**
   * WORKER / OPERATOR ONLY (P2-05) - called by the operator-run offboarding CLI, never by the API.
   *
   * Erases EVERY object (all versions and delete markers) under a tenant's
   * `<tenantId>/` prefix — the storage leg of tenant offboarding. Returns the
   * number of versions removed. Throws on any batch failure so a partial purge is
   * never reported as complete.
   */
  async purgeTenantPrefix(
    tenantId: string,
  ): Promise<{ versionsRemoved: number }> {
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) {
      // The prefix is the only thing standing between this and the whole bucket.
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'A tenant id is required to purge a storage prefix.',
      });
    }
    const prefix = `${tenantId}/`;
    const removed = await this.purgeVersionedPrefix(prefix, false);
    if (removed !== null) {
      await this.ledger?.clearTenant(tenantId);
      return { versionsRemoved: removed };
    }

    // No version listing: list current objects and delete them.
    const client = this.getClient();
    let total = 0;
    let token: string | undefined;
    do {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      const keys = (page.Contents ?? []).map((o) => ({ Key: o.Key! }));
      if (keys.length > 0) {
        await this.deleteBatch(keys);
        total += keys.length;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    await this.ledger?.clearTenant(tenantId);
    return { versionsRemoved: total };
  }

  /**
   * Deletes every version and delete marker whose key matches `target`
   * (`exact`) or starts with it. Returns the count, or `null` when the provider
   * cannot list versions at all.
   */
  private async purgeVersionedPrefix(
    target: string,
    exact: boolean,
  ): Promise<number | null> {
    const client = this.getClient();
    let total = 0;
    let keyMarker: string | undefined;
    let versionMarker: string | undefined;
    for (;;) {
      let page;
      try {
        page = await client.send(
          new ListObjectVersionsCommand({
            Bucket: this.bucket,
            Prefix: target,
            KeyMarker: keyMarker,
            VersionIdMarker: versionMarker,
          }),
        );
      } catch (err) {
        const name = (err as { name?: string })?.name ?? '';
        // Only "this provider has no versioning API" selects the fallback;
        // anything else (denied, network) must surface, not silently degrade.
        if (
          total === 0 &&
          /NotImplemented|NotSupported|Unsupported/i.test(name)
        ) {
          return null;
        }
        throw err;
      }
      const entries = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
        .filter((v) => v.Key && (!exact || v.Key === target))
        .map((v) => ({ Key: v.Key!, VersionId: v.VersionId }));
      if (entries.length > 0) {
        await this.deleteBatch(entries);
        total += entries.length;
      }
      if (!page.IsTruncated) return total;
      keyMarker = page.NextKeyMarker;
      versionMarker = page.NextVersionIdMarker;
    }
  }

  /** DeleteObjects takes at most 1000 keys; a per-key error is a failure of the purge. */
  private async deleteBatch(
    objects: Array<{ Key: string; VersionId?: string }>,
  ): Promise<void> {
    for (let i = 0; i < objects.length; i += 1000) {
      const result = await this.getClient().send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: objects.slice(i, i + 1000), Quiet: true },
        }),
      );
      if (result.Errors && result.Errors.length > 0) {
        throw new AppError(ErrorCode.INTERNAL_ERROR, {
          message: `Storage purge failed for ${result.Errors.length} object(s).`,
        });
      }
    }
  }

  /**
   * SUB-09: the real size of an object in the bucket, or null when it is not there. Used by the
   * reconciliation job (unlike {@link objectSize} it takes no tenant and does not throw on a miss).
   */
  async headObjectSize(key: string): Promise<number | null> {
    try {
      const head = await this.getClient().send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return Number(head.ContentLength ?? 0);
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } })
        ?.$metadata?.httpStatusCode;
      if (status === 404) return null;
      throw err;
    }
  }

  /**
   * SUB-09: one page of the CURRENT objects under `<tenantId>/` (keys and sizes, straight from the
   * bucket). Non-current versions and delete markers are not listed: they are retention internals,
   * not something the clinic stored.
   */
  async listTenantObjects(
    tenantId: string,
    continuationToken?: string,
    pageSize = 1000,
  ): Promise<{
    objects: { key: string; size: number }[];
    next?: string;
  }> {
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'A tenant id is required to list a storage prefix.',
      });
    }
    const page = await this.getClient().send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: `${tenantId}/`,
        ContinuationToken: continuationToken,
        MaxKeys: pageSize,
      }),
    );
    return {
      objects: (page.Contents ?? [])
        .filter((o) => o.Key)
        .map((o) => ({ key: o.Key as string, size: Number(o.Size ?? 0) })),
      next: page.IsTruncated ? page.NextContinuationToken : undefined,
    };
  }

  /** SUB-09: the top-level prefixes of the bucket (tenant ids, plus anything that should not be there). */
  async listTopLevelPrefixes(): Promise<string[]> {
    const client = this.getClient();
    const out: string[] = [];
    let token: string | undefined;
    do {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Delimiter: '/',
          ContinuationToken: token,
        }),
      );
      for (const p of page.CommonPrefixes ?? []) {
        if (p.Prefix) out.push(p.Prefix.replace(/\/$/, ''));
      }
      // Objects directly at the root have no tenant prefix at all.
      for (const o of page.Contents ?? []) if (o.Key) out.push(o.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return out;
  }

  /**
   * Marketplace BE-3 (T099, contract C12) — server-side object STREAM read.
   * Distinct from `getSignedDownloadUrl` (a presigned URL — never appropriate
   * for a public-facing proxy, since it would hand the private bucket's URL
   * to the browser/CDN) and from `downloadObject` (buffers the whole object
   * into memory for a trusted server-side pipeline). The public avatar proxy
   * needs the bytes to forward, never the URL, so it streams straight
   * through instead of buffering.
   */
  async getObjectStream(
    key: string,
    tenantId: string,
  ): Promise<{
    body: NodeJS.ReadableStream;
    contentType: string;
    contentLength?: number;
    etag?: string;
  }> {
    this.assertKeyBelongsToTenant(key, tenantId);
    await this.assertNotQuarantined(key);
    let result: GetObjectCommandOutput;
    try {
      result = await this.getClient().send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
    } catch (err) {
      // A referenced key with no live object behind it (deleted from the
      // bucket out from under a still-referencing row, or similar) is
      // "not found" to every caller, not a server failure — most visibly
      // for T099's public avatar proxy, where this must be the SAME 404 as
      // an ineligible/unknown doctor, never a raw 500 with provider detail.
      if ((err as { name?: string })?.name === 'NoSuchKey') {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Object not found',
          cause: err,
        });
      }
      throw err;
    }
    if (!result.Body) {
      throw new AppError(ErrorCode.INTERNAL_ERROR, {
        message: 'Stored object has no readable body.',
      });
    }
    return {
      body: result.Body as NodeJS.ReadableStream,
      contentType: result.ContentType ?? 'application/octet-stream',
      contentLength: result.ContentLength,
      etag: result.ETag,
    };
  }
}
