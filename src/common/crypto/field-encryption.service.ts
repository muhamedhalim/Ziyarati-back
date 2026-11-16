import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { DataSource } from 'typeorm';

import { FieldCipherRegistry } from './field-cipher.registry';

/**
 * Envelope encryption for sensitive patient identifiers (audit F-20).
 *
 *   KEK  (AWS KMS key, never leaves KMS)
 *    └─ wraps ──> DEK (AES-256 data key, one ACTIVE per purpose, stored wrapped in
 *                      `data_encryption_keys`; unwrapped copies live only in process memory)
 *                       └─ encrypts ──> field values  `enc:v2:<dekId>:<iv>:<tag>:<ciphertext>`
 *
 * Why a key TABLE and not a KMS call per value: ORM column transformers are synchronous. The DEKs
 * are unwrapped once at boot (a handful of KMS Decrypt calls), so per-value encryption is local and
 * fast, and the running app needs no KMS round trip on the request path.
 *
 * Rotation: `rotateDataKey()` retires the active DEK and creates a new one; old DEKs stay readable,
 * so nothing breaks, and `field-encryption-run reencrypt` moves rows onto the new key. KMS's own
 * automatic key rotation is transparent (Decrypt keeps working on old material).
 *
 * Exact-match search: `blindIndex()` is HMAC-SHA256 under a SEPARATE key (never the DEK), scoped to
 * the tenant, so equal values in two clinics do not correlate and the index alone reveals nothing.
 *
 * Modes (`FIELD_ENCRYPTION_MODE`): `off` (default) leaves values as they are, reads still decrypt
 * anything already encrypted, and `on` encrypts every write. Nothing changes until an operator
 * provisions the KMS key and flips the mode.
 */
export const FIELD_ENVELOPE_PREFIX = 'enc:v2:';
export const PATIENT_IDENTIFIER_PURPOSE = 'patient-identifiers';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const BLIND_PREFIX = 'v1.';

/** Wraps and unwraps data keys. KMS in production, a local KEK in development and tests. */
export interface DataKeyWrapper {
  readonly kekId: string;
  generate(): Promise<{ plaintext: Buffer; wrapped: Buffer }>;
  unwrap(wrapped: Buffer): Promise<Buffer>;
}

/** Test and development wrapper. Production config validation refuses it. */
export class LocalDataKeyWrapper implements DataKeyWrapper {
  readonly kekId = 'local';
  constructor(private readonly kek: Buffer) {
    if (kek.length !== KEY_BYTES) {
      throw new Error(
        `FIELD_ENCRYPTION_LOCAL_KEK must decode to ${KEY_BYTES} bytes`,
      );
    }
  }
  async generate() {
    const plaintext = randomBytes(KEY_BYTES);
    const iv = randomBytes(IV_BYTES);
    const c = createCipheriv(ALGORITHM, this.kek, iv);
    const ct = Buffer.concat([c.update(plaintext), c.final()]);
    return { plaintext, wrapped: Buffer.concat([iv, c.getAuthTag(), ct]) };
  }
  async unwrap(wrapped: Buffer) {
    const iv = wrapped.subarray(0, IV_BYTES);
    const tag = wrapped.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const d = createDecipheriv(ALGORITHM, this.kek, iv);
    d.setAuthTag(tag);
    return Buffer.concat([
      d.update(wrapped.subarray(IV_BYTES + TAG_BYTES)),
      d.final(),
    ]);
  }
}

/** AWS KMS wrapper: GenerateDataKey to create, Decrypt to unwrap, both bound to an encryption context. */
export class KmsDataKeyWrapper implements DataKeyWrapper {
  private client: import('@aws-sdk/client-kms').KMSClient | null = null;
  constructor(
    readonly kekId: string,
    private readonly region: string | undefined,
    private readonly purpose: string,
  ) {}

  private kms(): typeof import('@aws-sdk/client-kms') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('@aws-sdk/client-kms') as typeof import('@aws-sdk/client-kms');
  }
  private getClient() {
    if (!this.client) {
      this.client = new (this.kms().KMSClient)(
        this.region ? { region: this.region } : {},
      );
    }
    return this.client;
  }
  private context() {
    return { purpose: this.purpose };
  }
  async generate() {
    const { GenerateDataKeyCommand } = this.kms();
    const out = await this.getClient().send(
      new GenerateDataKeyCommand({
        KeyId: this.kekId,
        KeySpec: 'AES_256',
        EncryptionContext: this.context(),
      }),
    );
    if (!out.Plaintext || !out.CiphertextBlob)
      throw new Error('KMS returned no data key');
    return {
      plaintext: Buffer.from(out.Plaintext),
      wrapped: Buffer.from(out.CiphertextBlob),
    };
  }
  async unwrap(wrapped: Buffer) {
    const { DecryptCommand } = this.kms();
    const out = await this.getClient().send(
      new DecryptCommand({
        CiphertextBlob: wrapped,
        KeyId: this.kekId,
        EncryptionContext: this.context(),
      }),
    );
    if (!out.Plaintext) throw new Error('KMS returned no plaintext');
    return Buffer.from(out.Plaintext);
  }
}

interface LoadedKey {
  id: string;
  key: Buffer;
}

@Injectable()
export class FieldEncryptionService
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger('FieldEncryptionService');
  private readonly keys = new Map<string, LoadedKey>();
  private activeId: string | null = null;
  private wrapper: DataKeyWrapper | null = null;
  private blindKeys: Buffer[] = [];
  private mode: 'on' | 'off' = 'off';
  /** GAP-43: other replicas rotate/re-encrypt under keys this process has not loaded yet. */
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private lastRefreshAt = 0;
  /** An unknown key id triggers at most one reload per this window. */
  private static readonly MISS_REFRESH_MIN_INTERVAL_MS = 5_000;
  private static readonly PERIODIC_REFRESH_MS = 60_000;

  constructor(
    private readonly config: ConfigService,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  async onModuleInit(): Promise<void> {
    this.mode =
      this.config.get<string>('FIELD_ENCRYPTION_MODE') === 'on' ? 'on' : 'off';
    FieldCipherRegistry.set(this);
    this.wrapper = this.buildWrapper();
    this.blindKeys = this.loadBlindKeys();

    if (this.mode === 'on') {
      if (!this.wrapper) {
        throw new Error(
          'FIELD_ENCRYPTION_MODE=on needs FIELD_ENCRYPTION_KMS_KEY_ID (or FIELD_ENCRYPTION_LOCAL_KEK outside production)',
        );
      }
      if (this.blindKeys.length === 0) {
        throw new Error(
          'FIELD_ENCRYPTION_MODE=on needs FIELD_BLIND_INDEX_KEY (base64, 32 bytes)',
        );
      }
    }
    // Even with mode off, existing ciphertext must stay readable (e.g. after a rollback).
    if (this.wrapper) {
      await this.loadKeys();
      if (this.mode === 'on' && !this.activeId) await this.createActiveKey();
      this.startPeriodicRefresh();
    }
    this.logger.log(
      `Field encryption ${this.mode.toUpperCase()} (${this.wrapper?.kekId === 'local' ? 'local KEK' : this.wrapper ? 'KMS' : 'no key provider'}, ${this.keys.size} data key(s))`,
    );
  }

  onApplicationShutdown(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    if (FieldCipherRegistry.current() === this) FieldCipherRegistry.clear();
    for (const k of this.keys.values()) k.key.fill(0);
    this.keys.clear();
  }

  get enabled(): boolean {
    return this.mode === 'on';
  }

  isEncrypted(value: unknown): value is string {
    return typeof value === 'string' && value.startsWith(FIELD_ENVELOPE_PREFIX);
  }

  /** True when `value` is encrypted under the ACTIVE data key (used by the re-encrypt job). */
  isCurrent(value: string): boolean {
    return (
      this.isEncrypted(value) &&
      this.activeId !== null &&
      value.startsWith(`${FIELD_ENVELOPE_PREFIX}${this.activeId}:`)
    );
  }

  /** Encrypts under the active key. A no-op while the mode is off or for null/empty values. */
  encrypt(plaintext: string | null | undefined): string | null | undefined {
    if (plaintext === null || plaintext === undefined || plaintext === '')
      return plaintext;
    if (this.mode !== 'on' || this.isEncrypted(plaintext)) return plaintext;
    const active = this.activeId ? this.keys.get(this.activeId) : undefined;
    if (!active) throw new Error('No active data key is loaded');
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, active.key, iv);
    cipher.setAAD(Buffer.from(active.id));
    const ct = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    return `${FIELD_ENVELOPE_PREFIX}${active.id}:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
  }

  /** Decrypts an envelope; anything without the prefix is legacy plaintext and passes through. */
  decrypt(value: string | null | undefined): string | null | undefined {
    if (value === null || value === undefined || value === '') return value;
    if (!this.isEncrypted(value)) return value;
    const [id, ivB64, tagB64, ctB64] = value
      .slice(FIELD_ENVELOPE_PREFIX.length)
      .split(':');
    const loaded = id ? this.keys.get(id) : undefined;
    if (!loaded || !ivB64 || !tagB64 || !ctB64) {
      // GAP-43: `decrypt` is synchronous (it runs inside the ORM column
      // transformer), so it cannot load a key itself. A well-formed envelope under
      // an id this process has never seen means another replica rotated or
      // re-encrypted: reload in the background so the NEXT read succeeds, instead
      // of failing until every task is restarted.
      if (id && ivB64 && tagB64 && ctB64) this.requestKeyRefresh();
      throw new Error(
        'Stored identifier cannot be decrypted (unknown data key or malformed value)',
      );
    }
    try {
      const d = createDecipheriv(
        ALGORITHM,
        loaded.key,
        Buffer.from(ivB64, 'base64'),
      );
      d.setAAD(Buffer.from(loaded.id));
      d.setAuthTag(Buffer.from(tagB64, 'base64'));
      return Buffer.concat([
        d.update(Buffer.from(ctB64, 'base64')),
        d.final(),
      ]).toString('utf8');
    } catch {
      // Never echo the value or the underlying error.
      throw new Error(
        'Stored identifier failed authentication (wrong key or tampered data)',
      );
    }
  }

  /** Canonical form of an identifier for indexing: trimmed, upper-cased. */
  static normalize(value: string): string {
    return value.trim().toUpperCase();
  }

  /** HMAC blind index under the CURRENT index key, scoped to the tenant. Null while the mode is off. */
  blindIndex(
    tenantId: string,
    value: string | null | undefined,
  ): string | null {
    if (this.mode !== 'on' || !value || this.blindKeys.length === 0)
      return null;
    return this.indexWith(this.blindKeys[0], tenantId, value);
  }

  /** Every index value a lookup must try: current key first, then any previous key (rotation window). */
  blindIndexCandidates(
    tenantId: string,
    value: string | null | undefined,
  ): string[] {
    if (!value || this.blindKeys.length === 0) return [];
    return this.blindKeys.map((k) => this.indexWith(k, tenantId, value));
  }

  private indexWith(key: Buffer, tenantId: string, value: string): string {
    const mac = createHmac('sha256', key)
      .update(`${tenantId}\u0000${FieldEncryptionService.normalize(value)}`)
      .digest('hex');
    return `${BLIND_PREFIX}${mac}`;
  }

  /** Retires the active data key and creates a new one. Old keys stay readable. */
  async rotateDataKey(): Promise<string> {
    if (!this.wrapper) throw new Error('No key provider is configured');
    await this.dataSource.query(
      `UPDATE "data_encryption_keys" SET "status" = 'RETIRED', "retired_at" = now() WHERE "purpose" = $1 AND "status" = 'ACTIVE'`,
      [PATIENT_IDENTIFIER_PURPOSE],
    );
    this.activeId = null;
    return this.createActiveKey();
  }

  // ───────────────────────────── internals ───────────────────────────── //

  private buildWrapper(): DataKeyWrapper | null {
    const kmsKey = this.config
      .get<string>('FIELD_ENCRYPTION_KMS_KEY_ID')
      ?.trim();
    if (kmsKey) {
      return new KmsDataKeyWrapper(
        kmsKey,
        this.config.get<string>('AWS_REGION') || undefined,
        PATIENT_IDENTIFIER_PURPOSE,
      );
    }
    const local = this.config.get<string>('FIELD_ENCRYPTION_LOCAL_KEK')?.trim();
    if (local) return new LocalDataKeyWrapper(Buffer.from(local, 'base64'));
    return null;
  }

  private loadBlindKeys(): Buffer[] {
    const keys: Buffer[] = [];
    for (const name of [
      'FIELD_BLIND_INDEX_KEY',
      'FIELD_BLIND_INDEX_KEY_PREVIOUS',
    ]) {
      const raw = this.config.get<string>(name)?.trim();
      if (!raw) continue;
      const buf = Buffer.from(raw, 'base64');
      if (buf.length !== KEY_BYTES) {
        throw new Error(`${name} must decode to exactly ${KEY_BYTES} bytes`);
      }
      keys.push(buf);
    }
    return keys;
  }

  private startPeriodicRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setInterval(
      () => this.requestKeyRefresh(true),
      FieldEncryptionService.PERIODIC_REFRESH_MS,
    );
    this.refreshTimer.unref();
  }

  /** Fire-and-forget reload of the data keys; rate-limited and never throws. */
  private requestKeyRefresh(periodic = false): void {
    if (!this.wrapper || this.refreshInFlight) return;
    const now = Date.now();
    if (
      !periodic &&
      now - this.lastRefreshAt <
        FieldEncryptionService.MISS_REFRESH_MIN_INTERVAL_MS
    ) {
      return;
    }
    this.lastRefreshAt = now;
    this.refreshInFlight = this.loadKeys()
      .catch((err: unknown) => {
        this.logger.warn({
          event: 'field_encryption.key_refresh_failed',
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.refreshInFlight = null;
      });
  }

  /** Test seam: resolves when a requested background reload has finished. */
  async settleKeyRefresh(): Promise<void> {
    await this.refreshInFlight;
  }

  private async loadKeys(): Promise<void> {
    const rows: Array<{
      id: string;
      wrapped_key: string;
      kek_id: string;
      status: string;
    }> = await this.dataSource.query(
      `SELECT "id", "wrapped_key", "kek_id", "status" FROM "data_encryption_keys" WHERE "purpose" = $1`,
      [PATIENT_IDENTIFIER_PURPOSE],
    );
    for (const row of rows) {
      if (this.keys.has(row.id)) continue;
      const key = await this.wrapper!.unwrap(
        Buffer.from(row.wrapped_key, 'base64'),
      );
      this.keys.set(row.id, { id: row.id, key });
      if (row.status === 'ACTIVE') this.activeId = row.id;
    }
  }

  private async createActiveKey(): Promise<string> {
    const { plaintext, wrapped } = await this.wrapper!.generate();
    const id = randomUUID();
    try {
      await this.dataSource.query(
        `INSERT INTO "data_encryption_keys" ("id", "purpose", "wrapped_key", "kek_id", "status") VALUES ($1, $2, $3, $4, 'ACTIVE')`,
        [
          id,
          PATIENT_IDENTIFIER_PURPOSE,
          wrapped.toString('base64'),
          this.wrapper!.kekId,
        ],
      );
    } catch (err) {
      // Another replica won the race for the single ACTIVE key (partial unique index): use theirs.
      plaintext.fill(0);
      await this.loadKeys();
      if (this.activeId) return this.activeId;
      throw err;
    }
    this.keys.set(id, { id, key: plaintext });
    this.activeId = id;
    this.logger.log({ event: 'field_encryption.data_key_created', key_id: id });
    return id;
  }
}
