import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { DataSource } from 'typeorm';

import { EncryptionService } from '../../../common/crypto/encryption.service';

/**
 * Envelope encryption for NPHIES exchange evidence (spec 020, Phase 2 close-out, decision 1).
 *
 *   KEK (AWS KMS key; a local key only outside production)   -- versioned by `kek_id`
 *    └─ wraps ──> DEK (AES-256 data key, one ACTIVE, rows in `data_encryption_keys`, purpose `nphies-evidence`)
 *                  └─ encrypts ──> evidence body   `enc:ev1:<dekId>:<iv>:<tag>:<ciphertext>`
 *
 * Why this makes rotation safe with an append-only table: the evidence rows are never rewritten. Moving to a new KEK
 * re-wraps the (few, mutable) DEK rows; the ciphertext in the immutable table is untouched and stays readable. The
 * AAD binds every ciphertext to its DEK, tenant, message and kind, so a body copied to another row or tenant does not
 * authenticate.
 *
 * Legacy `enc:v1:` bodies (written with `CREDENTIALS_ENCRYPTION_KEY`) are still read through `EncryptionService`.
 * `NphiesEvidenceRotationService` gives each of them a verified envelope copy in `nphies_evidence_reencryptions`;
 * readers prefer that copy, so the old key can be retired once none is left without one.
 *
 * Without a configured KEK the cipher falls back to the legacy format. Env validation makes the KEK mandatory for the
 * `oba` and `production` environments, so only the simulator and disabled mode can run on the fallback.
 *
 * Nothing in this file logs a key, a wrapped key, a plaintext or a ciphertext.
 */
export const EVIDENCE_ENVELOPE_PREFIX = 'enc:ev1:';
export const EVIDENCE_KEY_PURPOSE = 'nphies-evidence';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** What binds a ciphertext to its row. All four parts are authenticated (GCM AAD). */
export interface EvidenceContext {
  tenantId: string;
  messageId: string;
  kind: string;
}

/** Wraps and unwraps data keys. `kekId` is stored with each wrapped key and names the KEK version. */
export interface EvidenceKeyWrapper {
  readonly kekId: string;
  generate(): Promise<{ plaintext: Buffer; wrapped: Buffer }>;
  wrap(plaintext: Buffer): Promise<Buffer>;
  unwrap(wrapped: Buffer): Promise<Buffer>;
}

/** Development and test KEK. The id is derived from the key, so two different keys can never share an id. */
export class LocalEvidenceKeyWrapper implements EvidenceKeyWrapper {
  readonly kekId: string;
  constructor(private readonly kek: Buffer) {
    if (kek.length !== KEY_BYTES) {
      throw new Error(
        `The local evidence KEK must decode to exactly ${KEY_BYTES} bytes`,
      );
    }
    this.kekId = `local:${createHash('sha256').update(kek).digest('hex').slice(0, 12)}`;
  }
  async generate() {
    const plaintext = randomBytes(KEY_BYTES);
    return { plaintext, wrapped: await this.wrap(plaintext) };
  }
  async wrap(plaintext: Buffer) {
    const iv = randomBytes(IV_BYTES);
    const c = createCipheriv(ALGORITHM, this.kek, iv);
    c.setAAD(Buffer.from(EVIDENCE_KEY_PURPOSE));
    const ct = Buffer.concat([c.update(plaintext), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]);
  }
  async unwrap(wrapped: Buffer) {
    const iv = wrapped.subarray(0, IV_BYTES);
    const tag = wrapped.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const d = createDecipheriv(ALGORITHM, this.kek, iv);
    d.setAAD(Buffer.from(EVIDENCE_KEY_PURPOSE));
    d.setAuthTag(tag);
    return Buffer.concat([
      d.update(wrapped.subarray(IV_BYTES + TAG_BYTES)),
      d.final(),
    ]);
  }
}

/**
 * AWS KMS wrapper (symmetric key). The encryption context carries the purpose, so a data key wrapped for another
 * purpose cannot be unwrapped here. NOTE: this class is exercised only against a fake client in tests; it has not
 * been run against a real KMS key (no AWS access is allowed in this work).
 */
export class KmsEvidenceKeyWrapper implements EvidenceKeyWrapper {
  private client: import('@aws-sdk/client-kms').KMSClient | null = null;
  constructor(
    readonly kekId: string,
    private readonly region: string | undefined,
    private readonly clientFactory?: () => import('@aws-sdk/client-kms').KMSClient,
  ) {}

  private kms(): typeof import('@aws-sdk/client-kms') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('@aws-sdk/client-kms') as typeof import('@aws-sdk/client-kms');
  }
  private getClient() {
    if (!this.client) {
      this.client =
        this.clientFactory?.() ??
        new (this.kms().KMSClient)(this.region ? { region: this.region } : {});
    }
    return this.client;
  }
  private context() {
    return { purpose: EVIDENCE_KEY_PURPOSE };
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
    if (!out.Plaintext || !out.CiphertextBlob) {
      throw new Error('KMS returned no data key');
    }
    return {
      plaintext: Buffer.from(out.Plaintext),
      wrapped: Buffer.from(out.CiphertextBlob),
    };
  }
  async wrap(plaintext: Buffer) {
    const { EncryptCommand } = this.kms();
    const out = await this.getClient().send(
      new EncryptCommand({
        KeyId: this.kekId,
        Plaintext: plaintext,
        EncryptionContext: this.context(),
      }),
    );
    if (!out.CiphertextBlob) throw new Error('KMS returned no ciphertext');
    return Buffer.from(out.CiphertextBlob);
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

/** The configuration names read here. Values are never logged. */
export const EVIDENCE_KEK_ENV = {
  KMS_CURRENT: 'NPHIES_EVIDENCE_KMS_KEY_ID',
  KMS_PREVIOUS: 'NPHIES_EVIDENCE_KMS_KEY_ID_PREVIOUS',
  LOCAL_CURRENT: 'NPHIES_EVIDENCE_LOCAL_KEK',
  LOCAL_PREVIOUS: 'NPHIES_EVIDENCE_LOCAL_KEK_PREVIOUS',
} as const;

interface LoadedKey {
  id: string;
  key: Buffer;
}

@Injectable()
export class NphiesEvidenceCipher implements OnApplicationShutdown {
  private readonly logger = new Logger('NphiesEvidenceCipher');
  private readonly keys = new Map<string, LoadedKey>();
  private readonly wrappers = new Map<string, EvidenceKeyWrapper>();
  private current: EvidenceKeyWrapper | null = null;
  private activeId: string | null = null;
  private ready: Promise<void> | null = null;
  private warnedFallback = false;

  constructor(
    private readonly config: ConfigService,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly legacy: EncryptionService,
  ) {
    this.buildWrappers();
  }

  private kmsFactory(id: string): EvidenceKeyWrapper {
    return new KmsEvidenceKeyWrapper(
      id,
      this.config.get<string>('AWS_REGION') || undefined,
    );
  }

  onApplicationShutdown(): void {
    for (const k of this.keys.values()) k.key.fill(0);
    this.keys.clear();
  }

  /** True when a current KEK is configured (the envelope is used for new writes). */
  get configured(): boolean {
    return this.current !== null;
  }

  get currentKekId(): string | null {
    return this.current?.kekId ?? null;
  }

  get activeDekId(): string | null {
    return this.activeId;
  }

  /** KEK ids this process can unwrap with (current first). Names only. */
  get knownKekIds(): string[] {
    return [...this.wrappers.keys()];
  }

  wrapperFor(kekId: string): EvidenceKeyWrapper | undefined {
    return this.wrappers.get(kekId);
  }

  isEnvelope(value: string): boolean {
    return value.startsWith(EVIDENCE_ENVELOPE_PREFIX);
  }

  /** Encrypts under the active data key, or in the legacy format when no KEK is configured. */
  async encrypt(plaintext: string, ctx: EvidenceContext): Promise<string> {
    await this.init();
    if (!this.current || !this.activeId) {
      if (!this.warnedFallback) {
        this.warnedFallback = true;
        this.logger.warn(
          `No ${EVIDENCE_KEK_ENV.KMS_CURRENT} or ${EVIDENCE_KEK_ENV.LOCAL_CURRENT}: evidence uses the legacy credentials key (simulator and disabled mode only; oba and production are refused at boot).`,
        );
      }
      return this.legacy.encrypt(plaintext);
    }
    const active = this.keys.get(this.activeId);
    if (!active) throw new Error('No active evidence data key is loaded');
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, active.key, iv);
    cipher.setAAD(this.aad(active.id, ctx));
    const ct = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    return `${EVIDENCE_ENVELOPE_PREFIX}${active.id}:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
  }

  /** Decrypts either format. Never echoes the value or the underlying error. */
  async decrypt(value: string, ctx: EvidenceContext): Promise<string> {
    if (!this.isEnvelope(value)) return this.legacy.decrypt(value);
    await this.init();
    const [id, ivB64, tagB64, ctB64] = value
      .slice(EVIDENCE_ENVELOPE_PREFIX.length)
      .split(':');
    if (!id || !ivB64 || !tagB64 || !ctB64) {
      throw new Error('Stored evidence is malformed and cannot be decrypted');
    }
    let loaded = this.keys.get(id);
    if (!loaded) {
      await this.loadKeys(); // another replica may have rotated
      loaded = this.keys.get(id);
    }
    if (!loaded) {
      throw new Error(
        'Stored evidence cannot be decrypted: its data key is unknown or its KEK is not available to this process',
      );
    }
    try {
      const d = createDecipheriv(
        ALGORITHM,
        loaded.key,
        Buffer.from(ivB64, 'base64'),
      );
      d.setAAD(this.aad(loaded.id, ctx));
      d.setAuthTag(Buffer.from(tagB64, 'base64'));
      return Buffer.concat([
        d.update(Buffer.from(ctB64, 'base64')),
        d.final(),
      ]).toString('utf8');
    } catch {
      throw new Error(
        'Stored evidence failed authentication (wrong key, wrong row or tampered data)',
      );
    }
  }

  /**
   * The exact stored bytes of one evidence row: the envelope copy in the side table when one exists, otherwise the
   * row itself. The row is never modified.
   */
  async readBody(row: {
    id: string;
    tenantId: string;
    messageId: string;
    kind: string;
    bodyEnc: string;
  }): Promise<string> {
    const ctx = {
      tenantId: row.tenantId,
      messageId: row.messageId,
      kind: row.kind,
    };
    if (!this.isEnvelope(row.bodyEnc)) {
      const copy: Array<{ body_enc: string }> = await this.dataSource.query(
        `SELECT body_enc FROM nphies_evidence_reencryptions WHERE evidence_id = $1 AND "tenantId" = $2`,
        [row.id, row.tenantId],
      );
      if (copy[0]) return this.decrypt(copy[0].body_enc, ctx);
    }
    return this.decrypt(row.bodyEnc, ctx);
  }

  /** Retires the active data key and creates a new one. Old data keys stay readable. */
  async rotateDataKey(): Promise<string> {
    await this.init();
    const wrapper = this.requireCurrent();
    const { plaintext, wrapped } = await wrapper.generate();
    const id = randomUUID();
    await this.dataSource.transaction(async (m) => {
      await m.query(
        `UPDATE "data_encryption_keys" SET "status" = 'RETIRED', "retired_at" = now() WHERE "purpose" = $1 AND "status" = 'ACTIVE'`,
        [EVIDENCE_KEY_PURPOSE],
      );
      await m.query(
        `INSERT INTO "data_encryption_keys" ("id", "purpose", "wrapped_key", "kek_id", "status") VALUES ($1, $2, $3, $4, 'ACTIVE')`,
        [id, EVIDENCE_KEY_PURPOSE, wrapped.toString('base64'), wrapper.kekId],
      );
    });
    this.keys.set(id, { id, key: plaintext });
    this.activeId = id;
    this.logger.log({ event: 'nphies_evidence.data_key_rotated', key_id: id });
    return id;
  }

  /** Reloads the data keys from the table (rotation by another replica, or after a re-wrap). */
  async reload(): Promise<void> {
    await this.init();
    await this.loadKeys();
  }

  // ───────────────────────────── internals ───────────────────────────── //

  private aad(dekId: string, ctx: EvidenceContext): Buffer {
    return Buffer.from(
      `${dekId}|${ctx.tenantId}|${ctx.messageId}|${ctx.kind}`,
      'utf8',
    );
  }

  private requireCurrent(): EvidenceKeyWrapper {
    if (!this.current) {
      throw new Error(
        `No evidence KEK is configured (${EVIDENCE_KEK_ENV.KMS_CURRENT} or, outside production, ${EVIDENCE_KEK_ENV.LOCAL_CURRENT})`,
      );
    }
    return this.current;
  }

  private buildWrappers(): void {
    const add = (w: EvidenceKeyWrapper, isCurrent: boolean) => {
      if (!this.wrappers.has(w.kekId)) this.wrappers.set(w.kekId, w);
      if (isCurrent) this.current = w;
    };
    const local = (name: string): Buffer | null => {
      const raw = this.config.get<string>(name)?.trim();
      if (!raw) return null;
      const buf = Buffer.from(raw, 'base64');
      if (buf.length !== KEY_BYTES) {
        throw new Error(`${name} must decode to exactly ${KEY_BYTES} bytes`);
      }
      return buf;
    };
    const kmsCurrent = this.config
      .get<string>(EVIDENCE_KEK_ENV.KMS_CURRENT)
      ?.trim();
    const kmsPrevious = this.config
      .get<string>(EVIDENCE_KEK_ENV.KMS_PREVIOUS)
      ?.trim();
    const localCurrent = local(EVIDENCE_KEK_ENV.LOCAL_CURRENT);
    const localPrevious = local(EVIDENCE_KEK_ENV.LOCAL_PREVIOUS);
    if (kmsCurrent) add(this.kmsFactory(kmsCurrent), true);
    else if (localCurrent) add(new LocalEvidenceKeyWrapper(localCurrent), true);
    // previous KEKs are for unwrapping and re-wrapping only; they are never the current one
    if (kmsPrevious) add(this.kmsFactory(kmsPrevious), false);
    if (localPrevious) add(new LocalEvidenceKeyWrapper(localPrevious), false);
    // a current KMS key still lets a local previous key be read during a migration from local to KMS
  }

  private init(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        if (!this.current) return;
        await this.loadKeys();
        if (!this.activeId) await this.createActiveKey();
      })().catch((e) => {
        this.ready = null;
        throw e;
      });
    }
    return this.ready;
  }

  private async loadKeys(): Promise<void> {
    const rows: Array<{
      id: string;
      wrapped_key: string;
      kek_id: string;
      status: string;
    }> = await this.dataSource.query(
      `SELECT "id", "wrapped_key", "kek_id", "status" FROM "data_encryption_keys" WHERE "purpose" = $1`,
      [EVIDENCE_KEY_PURPOSE],
    );
    for (const row of rows) {
      if (this.keys.has(row.id)) {
        if (row.status === 'ACTIVE') this.activeId = row.id;
        continue;
      }
      const wrapper = this.wrappers.get(row.kek_id);
      if (!wrapper) {
        // Its KEK is not available here: the key stays unloaded and evidence under it cannot be read by this process.
        this.logger.warn({
          event: 'nphies_evidence.kek_unavailable',
          key_id: row.id,
        });
        continue;
      }
      const key = await wrapper.unwrap(Buffer.from(row.wrapped_key, 'base64'));
      this.keys.set(row.id, { id: row.id, key });
      if (row.status === 'ACTIVE') this.activeId = row.id;
    }
  }

  private async createActiveKey(): Promise<void> {
    const wrapper = this.requireCurrent();
    const { plaintext, wrapped } = await wrapper.generate();
    const id = randomUUID();
    try {
      await this.dataSource.query(
        `INSERT INTO "data_encryption_keys" ("id", "purpose", "wrapped_key", "kek_id", "status") VALUES ($1, $2, $3, $4, 'ACTIVE')`,
        [id, EVIDENCE_KEY_PURPOSE, wrapped.toString('base64'), wrapper.kekId],
      );
    } catch (err) {
      // another replica won the race for the single ACTIVE key (partial unique index): use theirs
      plaintext.fill(0);
      await this.loadKeys();
      if (this.activeId) return;
      throw new Error(
        'An active evidence data key exists but its KEK is not available to this process: check the NPHIES_EVIDENCE_* configuration',
        { cause: err },
      );
    }
    this.keys.set(id, { id, key: plaintext });
    this.activeId = id;
    this.logger.log({ event: 'nphies_evidence.data_key_created', key_id: id });
  }
}
