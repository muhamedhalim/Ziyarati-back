import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, timingSafeEqual } from 'node:crypto';
import { DataSource } from 'typeorm';

import {
  EVIDENCE_KEY_PURPOSE,
  NphiesEvidenceCipher,
} from './nphies-evidence-cipher.service';
import { returnedRows } from './nphies-ledger.service';

/**
 * Operator-facing rotation and verification for NPHIES evidence encryption (spec 020, Phase 2 close-out, decision 1).
 *
 * What this service does, and what it never does:
 *  - It NEVER updates, deletes or re-encrypts a row of `nphies_exchange_evidence` (append-only by trigger, untouched).
 *  - It NEVER deletes or retires a key. Retiring an old KEK or the old credentials key is an operator action that
 *    this service only reports as permitted or not (`retirement`), and only on verified facts.
 *  - Every write is a dry run unless `apply` is true. Output is counts and ids of keys only: no key, plaintext,
 *    ciphertext or evidence content.
 *
 * Steps (infra/runbooks/secret-rotation.md, row 12):
 *   1. new KEK configured as current, the old one as `..._PREVIOUS`; deploy.
 *   2. `rewrapDataKeys` moves every data key onto the new KEK (the evidence rows are not touched).
 *   3. `reencryptLegacy` gives every old `enc:v1:` row a verified envelope copy (side table, append-only).
 *   4. `retirement(currentOnly)` reads EVERYTHING with a cipher that has no previous KEK and no credentials key:
 *      only if it reports no failures and nothing left may the old keys be removed (after the recovery evidence is
 *      written down by the operator).
 */
export interface EvidenceKeyStatus {
  activeKekId: string | null;
  knownKekIds: string[];
  dataKeys: {
    total: number;
    active: number;
    byKek: Record<string, number>;
    onOtherKek: number;
  };
  evidence: {
    total: number;
    envelope: number;
    legacy: number;
    legacyWithCopy: number;
    legacyWithoutCopy: number;
  };
}

export interface VerifyResult {
  checked: number;
  ok: number;
  /** could not be decrypted or authenticated */
  failed: number;
  /** decrypted, but the bytes do not match the stored SHA-256 or length */
  mismatched: number;
}

export interface RetirementReport {
  verify: VerifyResult;
  dataKeysOnOtherKek: number;
  legacyWithoutCopy: number;
  /** safe to remove NPHIES_EVIDENCE_*_PREVIOUS (every data key is on the current KEK and every body reads without it) */
  previousKekRetirable: boolean;
  /** safe to remove CREDENTIALS_ENCRYPTION_KEY(_PREVIOUS) as far as evidence is concerned */
  legacyKeyRetirable: boolean;
  reasons: string[];
}

const sha256Hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');

@Injectable()
export class NphiesEvidenceRotationService {
  private readonly logger = new Logger('NphiesEvidenceRotation');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly cipher: NphiesEvidenceCipher,
  ) {}

  async status(): Promise<EvidenceKeyStatus> {
    await this.cipher.reload().catch(() => undefined);
    const keys: Array<{ kek_id: string; status: string; n: number }> =
      await this.dataSource.query(
        `SELECT kek_id, status, count(*)::int AS n FROM data_encryption_keys WHERE purpose = $1 GROUP BY kek_id, status`,
        [EVIDENCE_KEY_PURPOSE],
      );
    const current = this.cipher.currentKekId;
    const byKek: Record<string, number> = {};
    let total = 0;
    let active = 0;
    let onOtherKek = 0;
    for (const k of keys) {
      byKek[k.kek_id] = (byKek[k.kek_id] ?? 0) + Number(k.n);
      total += Number(k.n);
      if (k.status === 'ACTIVE') active += Number(k.n);
      if (k.kek_id !== current) onOtherKek += Number(k.n);
    }
    const [ev] = (await this.dataSource.query(`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE e.body_enc LIKE 'enc:ev1:%')::int AS envelope,
             count(*) FILTER (WHERE e.body_enc LIKE 'enc:v1:%')::int AS legacy,
             count(*) FILTER (WHERE e.body_enc LIKE 'enc:v1:%' AND r.id IS NOT NULL)::int AS with_copy
        FROM nphies_exchange_evidence e
        LEFT JOIN nphies_evidence_reencryptions r ON r.evidence_id = e.id AND r."tenantId" = e."tenantId"
    `)) as Array<{
      total: number;
      envelope: number;
      legacy: number;
      with_copy: number;
    }>;
    return {
      activeKekId: current,
      knownKekIds: this.cipher.knownKekIds,
      dataKeys: { total, active, byKek, onOtherKek },
      evidence: {
        total: Number(ev.total),
        envelope: Number(ev.envelope),
        legacy: Number(ev.legacy),
        legacyWithCopy: Number(ev.with_copy),
        legacyWithoutCopy: Number(ev.legacy) - Number(ev.with_copy),
      },
    };
  }

  /**
   * Moves every data key wrapped by a previous KEK onto the current KEK. The new wrapping is verified (it must
   * unwrap to the same key) before the row is changed, and the change is optimistic (a concurrent change wins).
   */
  async rewrapDataKeys(apply: boolean): Promise<{
    examined: number;
    rewrapped: number;
    failed: number;
  }> {
    const current = this.cipher.currentKekId;
    const target = current ? this.cipher.wrapperFor(current) : undefined;
    if (!current || !target) {
      throw new Error('No current evidence KEK is configured');
    }
    const rows: Array<{ id: string; wrapped_key: string; kek_id: string }> =
      await this.dataSource.query(
        `SELECT id, wrapped_key, kek_id FROM data_encryption_keys WHERE purpose = $1 AND kek_id <> $2 ORDER BY created_at`,
        [EVIDENCE_KEY_PURPOSE, current],
      );
    let rewrapped = 0;
    let failed = 0;
    for (const row of rows) {
      const from = this.cipher.wrapperFor(row.kek_id);
      if (!from) {
        failed++;
        continue;
      }
      let plain: Buffer | null = null;
      try {
        plain = await from.unwrap(Buffer.from(row.wrapped_key, 'base64'));
        const wrapped = await target.wrap(plain);
        const back = await target.unwrap(wrapped);
        if (back.length !== plain.length || !timingSafeEqual(back, plain)) {
          failed++;
          continue;
        }
        if (!apply) continue;
        const updated = returnedRows(
          await this.dataSource.query(
            `UPDATE data_encryption_keys SET wrapped_key = $1, kek_id = $2 WHERE id = $3 AND wrapped_key = $4 RETURNING id`,
            [wrapped.toString('base64'), current, row.id, row.wrapped_key],
          ),
        );
        if (updated.length === 1) {
          rewrapped++;
          this.logger.log({
            event: 'nphies_evidence.data_key_rewrapped',
            key_id: row.id,
          });
        }
      } catch {
        failed++;
      } finally {
        plain?.fill(0);
      }
    }
    return { examined: rows.length, rewrapped, failed };
  }

  /**
   * Gives each legacy `enc:v1:` evidence row a verified envelope copy in the append-only side table. The copy is
   * decrypted again and compared with the row's stored SHA-256 and length before it is kept; a row that does not
   * verify is reported and left without a copy (so the old key stays required for it).
   */
  async reencryptLegacy(
    apply: boolean,
    batchSize = 200,
  ): Promise<{ legacy: number; copied: number; failed: number }> {
    let copied = 0;
    let failed = 0;
    let legacy = 0;
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const rows: Array<{
        id: string;
        tenantId: string;
        message_id: string;
        kind: string;
        body_enc: string;
        sha256: string;
        byte_length: number;
      }> = await this.dataSource.query(
        `SELECT e.id, e."tenantId", e.message_id, e.kind, e.body_enc, e.sha256, e.byte_length
           FROM nphies_exchange_evidence e
           LEFT JOIN nphies_evidence_reencryptions r ON r.evidence_id = e.id AND r."tenantId" = e."tenantId"
          WHERE e.body_enc LIKE 'enc:v1:%' AND r.id IS NULL AND e.id > $1
          ORDER BY e.id LIMIT $2`,
        [after, batchSize],
      );
      if (rows.length === 0) break;
      for (const row of rows) {
        after = row.id;
        legacy++;
        if (!apply) continue;
        const ctx = {
          tenantId: row.tenantId,
          messageId: row.message_id,
          kind: row.kind,
        };
        try {
          const plain = await this.cipher.decrypt(row.body_enc, ctx);
          const bytes = Buffer.from(plain, 'utf8');
          if (
            sha256Hex(bytes) !== row.sha256 ||
            bytes.length !== Number(row.byte_length)
          ) {
            failed++;
            continue;
          }
          const enc = await this.cipher.encrypt(plain, ctx);
          if (!this.cipher.isEnvelope(enc)) {
            throw new Error('No evidence KEK is configured');
          }
          if ((await this.cipher.decrypt(enc, ctx)) !== plain) {
            failed++;
            continue;
          }
          await this.dataSource.query(
            `INSERT INTO nphies_evidence_reencryptions ("tenantId", evidence_id, body_enc, sha256)
             VALUES ($1, $2, $3, $4) ON CONFLICT (evidence_id) DO NOTHING`,
            [row.tenantId, row.id, enc, row.sha256],
          );
          copied++;
        } catch (e) {
          if (e instanceof Error && e.message.includes('No evidence KEK')) {
            throw e;
          }
          failed++;
        }
      }
    }
    return { legacy, copied, failed };
  }

  /**
   * Reads every evidence row through `reader` and checks the bytes against the stored SHA-256 and length. Nothing is
   * written. Pass a cipher built WITHOUT the previous KEK and the credentials key to prove they are no longer needed.
   */
  async verifyAll(
    reader: NphiesEvidenceCipher = this.cipher,
    batchSize = 500,
  ): Promise<VerifyResult> {
    const out: VerifyResult = { checked: 0, ok: 0, failed: 0, mismatched: 0 };
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const rows: Array<{
        id: string;
        tenantId: string;
        message_id: string;
        kind: string;
        body_enc: string;
        sha256: string;
        byte_length: number;
      }> = await this.dataSource.query(
        `SELECT id, "tenantId", message_id, kind, body_enc, sha256, byte_length
           FROM nphies_exchange_evidence WHERE id > $1 ORDER BY id LIMIT $2`,
        [after, batchSize],
      );
      if (rows.length === 0) break;
      for (const row of rows) {
        after = row.id;
        out.checked++;
        try {
          const plain = await reader.readBody({
            id: row.id,
            tenantId: row.tenantId,
            messageId: row.message_id,
            kind: row.kind,
            bodyEnc: row.body_enc,
          });
          const bytes = Buffer.from(plain, 'utf8');
          if (
            sha256Hex(bytes) === row.sha256 &&
            bytes.length === Number(row.byte_length)
          ) {
            out.ok++;
          } else {
            out.mismatched++;
          }
        } catch {
          out.failed++;
        }
      }
    }
    return out;
  }

  /**
   * Whether the old keys may be removed. `currentOnly` must be a cipher with no previous KEK and a legacy service
   * with no credentials key, so a pass proves everything still reads without them. This method only reports.
   */
  async retirement(
    currentOnly: NphiesEvidenceCipher,
  ): Promise<RetirementReport> {
    const status = await this.status();
    const verify = await this.verifyAll(currentOnly);
    const reasons: string[] = [];
    if (verify.failed > 0)
      reasons.push(
        `${verify.failed} body(ies) cannot be read with the current keys only`,
      );
    if (verify.mismatched > 0)
      reasons.push(
        `${verify.mismatched} body(ies) do not match their stored SHA-256`,
      );
    if (status.dataKeys.onOtherKek > 0)
      reasons.push(
        `${status.dataKeys.onOtherKek} data key(s) are still wrapped by a previous KEK`,
      );
    if (status.evidence.legacyWithoutCopy > 0)
      reasons.push(
        `${status.evidence.legacyWithoutCopy} legacy body(ies) have no verified envelope copy`,
      );
    const readsClean = verify.failed === 0 && verify.mismatched === 0;
    return {
      verify,
      dataKeysOnOtherKek: status.dataKeys.onOtherKek,
      legacyWithoutCopy: status.evidence.legacyWithoutCopy,
      previousKekRetirable: readsClean && status.dataKeys.onOtherKek === 0,
      legacyKeyRetirable: readsClean && status.evidence.legacyWithoutCopy === 0,
      reasons,
    };
  }
}
