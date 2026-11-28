/**
 * NPHIES spec 020, Phase 2 close-out (decision 1) — envelope encryption of exchange evidence, KEK rotation and the
 * retirement proof, against REAL Postgres. Synthetic data only; the keys are random per run; nothing leaves the
 * process; everything created is removed. No real KMS is contacted (the KMS wrapper is exercised against a fake).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import { EncryptionService } from '../../../common/crypto/encryption.service';
import { SeedDataSource } from '../../../seed/data-source';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import {
  EVIDENCE_ENVELOPE_PREFIX,
  EVIDENCE_KEY_PURPOSE,
  KmsEvidenceKeyWrapper,
  NphiesEvidenceCipher,
} from './nphies-evidence-cipher.service';
import { NphiesEvidenceRotationService } from './nphies-evidence-rotation.service';

const b64 = () => randomBytes(32).toString('base64');
const sha = (s: string) =>
  createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

describe('NPHIES evidence envelope encryption (decision 1)', () => {
  let ds: DataSource;
  const suffix = randomUUID().slice(0, 8);
  let tenantId = '';
  let otherTenantId = '';
  let profileId = '';
  const credKey = b64();
  const kekA = b64();
  const kekB = b64();
  const legacy = () => {
    const e = new EncryptionService(
      new ConfigService({ CREDENTIALS_ENCRYPTION_KEY: credKey }),
    );
    e.onModuleInit();
    return e;
  };
  const noCredKey = () => {
    const e = new EncryptionService(new ConfigService({}));
    e.onModuleInit();
    return e;
  };
  const cipherWith = (cfg: Record<string, string>, enc = legacy()) =>
    new NphiesEvidenceCipher(new ConfigService(cfg), ds, enc);

  const mkTenant = async (tag: string) => {
    const slug = `nphies-ev-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES ev ${tag}`, slug, `${slug}@example.test`],
    );
    return t.id as string;
  };
  const mkMessage = async (tid: string) =>
    (
      await ds.query(
        `INSERT INTO nphies_messages ("tenantId", provider_profile_id, environment, direction, event_code, bundle_id, message_header_id, request_sha256, state)
         VALUES ($1, $2, 'simulated', 'OUTBOUND', 'eligibility-request', $3, $4, $5, 'READY') RETURNING id`,
        [tid, profileId, randomUUID(), randomUUID(), 'a'.repeat(64)],
      )
    )[0].id as string;
  /** Inserts one evidence row the way the ledger does; returns the row id. */
  const insertEvidence = async (
    tid: string,
    messageId: string,
    kind: string,
    bodyEnc: string,
    plain: string,
    shaOverride?: string,
  ) =>
    (
      await ds.query(
        `INSERT INTO nphies_exchange_evidence ("tenantId", message_id, kind, body_enc, byte_length, sha256)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [
          tid,
          messageId,
          kind,
          bodyEnc,
          Buffer.byteLength(plain, 'utf8'),
          shaOverride ?? sha(plain),
        ],
      )
    )[0].id as string;
  const rowOf = async (id: string) =>
    (
      await ds.query(
        `SELECT id, "tenantId", message_id, kind, body_enc FROM nphies_exchange_evidence WHERE id = $1`,
        [id],
      )
    )[0];
  const asRow = (r: any) => ({
    id: r.id,
    tenantId: r.tenantId,
    messageId: r.message_id,
    kind: r.kind,
    bodyEnc: r.body_enc,
  });
  const tableDigest = async () =>
    (
      await ds.query(
        `SELECT md5(coalesce(string_agg(id::text || body_enc || sha256, ',' ORDER BY id), '')) AS d FROM nphies_exchange_evidence WHERE "tenantId" = ANY($1)`,
        [[tenantId, otherTenantId]],
      )
    )[0].d as string;
  const resetKeys = () =>
    ds.query(`DELETE FROM data_encryption_keys WHERE purpose = $1`, [
      EVIDENCE_KEY_PURPOSE,
    ]);

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    await resetKeys();
    tenantId = await mkTenant('a');
    otherTenantId = await mkTenant('b');
    profileId = (
      await ds.query(
        `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name)
         VALUES ($1, 'simulated', 'https://example.invalid/sys', $2, 'Synthetic') RETURNING id`,
        [tenantId, `EV-${randomUUID().slice(0, 10)}`],
      )
    )[0].id as string;
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        [
          'nphies_evidence_reencryptions',
          'nphies_exchange_evidence',
          'nphies_messages',
          'nphies_provider_profiles',
        ],
        [tenantId, otherTenantId],
      );
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [
        [tenantId, otherTenantId],
      ]);
      await m.query(`DELETE FROM data_encryption_keys WHERE purpose = $1`, [
        EVIDENCE_KEY_PURPOSE,
      ]);
    });
    await ds.destroy();
  });

  it('encrypts under a data key wrapped by the KEK, binds the ciphertext to its row, and reads it back', async () => {
    await resetKeys();
    const c = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekA });
    const mid = await mkMessage(tenantId);
    const ctx = { tenantId, messageId: mid, kind: 'REQUEST' };
    const plain = '{"synthetic":"evidence","n":1}';
    const enc = await c.encrypt(plain, ctx);
    expect(enc.startsWith(EVIDENCE_ENVELOPE_PREFIX)).toBe(true);
    expect(enc).not.toContain('synthetic');
    expect(await c.decrypt(enc, ctx)).toBe(plain);
    expect(await c.encrypt(plain, ctx)).not.toBe(enc); // fresh IV each time

    // the data key is stored wrapped, never in the clear
    const [dek] = await ds.query(
      `SELECT wrapped_key, kek_id, status FROM data_encryption_keys WHERE purpose = $1`,
      [EVIDENCE_KEY_PURPOSE],
    );
    expect(dek.status).toBe('ACTIVE');
    expect(dek.kek_id).toMatch(/^local:/);
    expect(dek.wrapped_key).not.toContain(kekA);

    // copied to another message, kind or tenant: it does not authenticate
    await expect(
      c.decrypt(enc, { ...ctx, messageId: randomUUID() }),
    ).rejects.toThrow(/authentication/);
    await expect(
      c.decrypt(enc, { ...ctx, kind: 'RESPONSE' }),
    ).rejects.toThrow();
    await expect(
      c.decrypt(enc, { ...ctx, tenantId: otherTenantId }),
    ).rejects.toThrow();
    // tampered
    const parts = enc.split(':');
    parts[parts.length - 1] = Buffer.from('tamper').toString('base64');
    await expect(c.decrypt(parts.join(':'), ctx)).rejects.toThrow();
  });

  it('KEK rotation re-wraps the data keys and never touches the immutable evidence rows', async () => {
    await resetKeys();
    const a = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekA });
    const mid = await mkMessage(tenantId);
    const plain = '{"synthetic":"before-rotation"}';
    const ctx = { tenantId, messageId: mid, kind: 'REQUEST' };
    const eid = await insertEvidence(
      tenantId,
      mid,
      'REQUEST',
      await a.encrypt(plain, ctx),
      plain,
    );
    const digestBefore = await tableDigest();

    // deploy with B as current and A as previous
    const b = cipherWith({
      NPHIES_EVIDENCE_LOCAL_KEK: kekB,
      NPHIES_EVIDENCE_LOCAL_KEK_PREVIOUS: kekA,
    });
    const svc = new NphiesEvidenceRotationService(ds, b);
    expect(await b.readBody(asRow(await rowOf(eid)))).toBe(plain); // still readable during the window
    expect((await svc.status()).dataKeys.onOtherKek).toBe(1);

    // a dry run changes nothing
    expect(await svc.rewrapDataKeys(false)).toMatchObject({
      examined: 1,
      rewrapped: 0,
      failed: 0,
    });
    expect((await svc.status()).dataKeys.onOtherKek).toBe(1);

    // not retirable yet: reading with B only fails while the data key is still on A
    const onlyB = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekB }, noCredKey());
    const early = await svc.retirement(onlyB);
    expect(early.previousKekRetirable).toBe(false);
    expect(early.verify.failed).toBeGreaterThan(0);

    expect(await svc.rewrapDataKeys(true)).toMatchObject({
      examined: 1,
      rewrapped: 1,
      failed: 0,
    });
    const status = await svc.status();
    expect(status.dataKeys.onOtherKek).toBe(0);
    expect(Object.keys(status.dataKeys.byKek)).toEqual([b.currentKekId]);

    // the evidence table is byte-identical, and still reads with B alone
    expect(await tableDigest()).toBe(digestBefore);
    const fresh = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekB }, noCredKey());
    expect(await fresh.readBody(asRow(await rowOf(eid)))).toBe(plain);
    const report = await svc.retirement(fresh);
    expect(report.previousKekRetirable).toBe(true);
    expect(report.verify.failed).toBe(0);
    expect(report.verify.mismatched).toBe(0);

    // A alone can no longer open anything: its key is genuinely not needed (and not usable)
    const onlyA = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekA });
    await expect(onlyA.readBody(asRow(await rowOf(eid)))).rejects.toThrow();
  });

  it('a new data key keeps every old body readable and new bodies use the new key', async () => {
    await resetKeys();
    const c = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekA });
    const mid = await mkMessage(tenantId);
    const ctx = { tenantId, messageId: mid, kind: 'REQUEST' };
    const first = await c.encrypt('{"v":1}', ctx);
    const oldId = c.activeDekId;
    const newId = await c.rotateDataKey();
    expect(newId).not.toBe(oldId);
    const second = await c.encrypt('{"v":2}', ctx);
    expect(first.split(':')[2]).toBe(oldId);
    expect(second.split(':')[2]).toBe(newId);
    expect(await c.decrypt(first, ctx)).toBe('{"v":1}');
    expect(await c.decrypt(second, ctx)).toBe('{"v":2}');
    const [{ n }] = await ds.query(
      `SELECT count(*)::int AS n FROM data_encryption_keys WHERE purpose = $1 AND status = 'ACTIVE'`,
      [EVIDENCE_KEY_PURPOSE],
    );
    expect(n).toBe(1);
  });

  it('legacy enc:v1 rows get a verified envelope copy; the original row is never changed; only then may the old key go', async () => {
    await resetKeys();
    const enc1 = legacy();
    const mid = await mkMessage(tenantId);
    const plain = '{"synthetic":"legacy-body"}';
    const eid = await insertEvidence(
      tenantId,
      mid,
      'REQUEST',
      enc1.encrypt(plain),
      plain,
    );
    // a legacy row whose stored hash is wrong must NOT get a copy
    const mid2 = await mkMessage(tenantId);
    const bad = '{"synthetic":"bad-hash"}';
    const badId = await insertEvidence(
      tenantId,
      mid2,
      'REQUEST',
      enc1.encrypt(bad),
      bad,
      'f'.repeat(64),
    );

    const c = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekA });
    const svc = new NphiesEvidenceRotationService(ds, c);
    const digestBefore = await tableDigest();
    expect(await c.readBody(asRow(await rowOf(eid)))).toBe(plain); // legacy still readable

    const strictBefore = await svc.retirement(
      cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekA }, noCredKey()),
    );
    expect(strictBefore.legacyKeyRetirable).toBe(false);
    expect(strictBefore.legacyWithoutCopy).toBeGreaterThanOrEqual(2);

    expect(await svc.reencryptLegacy(false)).toMatchObject({
      legacy: 2,
      copied: 0,
    });
    expect((await svc.status()).evidence.legacyWithCopy).toBe(0);

    expect(await svc.reencryptLegacy(true)).toMatchObject({
      legacy: 2,
      copied: 1,
      failed: 1,
    });
    expect(await tableDigest()).toBe(digestBefore); // nothing in the immutable table moved
    const [copy] = await ds.query(
      `SELECT body_enc, sha256 FROM nphies_evidence_reencryptions WHERE evidence_id = $1`,
      [eid],
    );
    expect(copy.body_enc.startsWith(EVIDENCE_ENVELOPE_PREFIX)).toBe(true);
    expect(copy.sha256).toBe(sha(plain));
    const none = await ds.query(
      `SELECT 1 FROM nphies_evidence_reencryptions WHERE evidence_id = $1`,
      [badId],
    );
    expect(none).toHaveLength(0);

    // readable WITHOUT the credentials key: the copy is what is read
    const strict = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekA }, noCredKey());
    expect(await strict.readBody(asRow(await rowOf(eid)))).toBe(plain);
    // the unverified row still needs the old key, so the old key is NOT yet retirable
    const report = await svc.retirement(strict);
    expect(report.legacyKeyRetirable).toBe(false);
    expect(report.legacyWithoutCopy).toBe(1);
    expect(report.reasons.join(' ')).toMatch(/no verified envelope copy/);

    // running it again is idempotent
    expect(await svc.reencryptLegacy(true)).toMatchObject({
      copied: 0,
      failed: 1,
    });
  });

  it('once every legacy row has a verified copy the old credentials key is reported retirable', async () => {
    await resetKeys();
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        ['nphies_evidence_reencryptions', 'nphies_exchange_evidence'],
        [tenantId, otherTenantId],
      );
    });
    const enc1 = legacy();
    const mid = await mkMessage(tenantId);
    const plain = '{"synthetic":"only-legacy"}';
    const eid = await insertEvidence(
      tenantId,
      mid,
      'REQUEST',
      enc1.encrypt(plain),
      plain,
    );
    const c = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekA });
    const svc = new NphiesEvidenceRotationService(ds, c);
    expect(await svc.reencryptLegacy(true)).toMatchObject({
      legacy: 1,
      copied: 1,
      failed: 0,
    });
    const strict = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekA }, noCredKey());
    const report = await svc.retirement(strict);
    expect(report).toMatchObject({
      legacyKeyRetirable: true,
      previousKekRetirable: true,
      legacyWithoutCopy: 0,
    });
    expect(await strict.readBody(asRow(await rowOf(eid)))).toBe(plain);
  });

  it('does not weaken the immutability triggers: the evidence rows and the copies refuse UPDATE and DELETE', async () => {
    const [row] = await ds.query(
      `SELECT id FROM nphies_exchange_evidence WHERE "tenantId" = $1 LIMIT 1`,
      [tenantId],
    );
    await expect(
      ds.query(
        `UPDATE nphies_exchange_evidence SET body_enc = 'enc:v1:x' WHERE id = $1`,
        [row.id],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(
      ds.query(`DELETE FROM nphies_exchange_evidence WHERE id = $1`, [row.id]),
    ).rejects.toThrow(/immutable/);
    const [copy] = await ds.query(
      `SELECT id FROM nphies_evidence_reencryptions WHERE "tenantId" = $1 LIMIT 1`,
      [tenantId],
    );
    await expect(
      ds.query(
        `UPDATE nphies_evidence_reencryptions SET sha256 = $2 WHERE id = $1`,
        [copy.id, '0'.repeat(64)],
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      ds.query(`DELETE FROM nphies_evidence_reencryptions WHERE id = $1`, [
        copy.id,
      ]),
    ).rejects.toThrow(/append-only/);
    const triggers = await ds.query(
      `SELECT tgname FROM pg_trigger WHERE tgrelid IN ('nphies_exchange_evidence'::regclass, 'nphies_evidence_reencryptions'::regclass) AND NOT tgisinternal ORDER BY tgname`,
    );
    expect(triggers.map((t: any) => t.tgname)).toEqual([
      'nphies_evidence_reencryptions_no_mutate',
      'nphies_exchange_evidence_no_mutate',
    ]);
  });

  it('a copy cannot point at another tenant (composite foreign key)', async () => {
    const [row] = await ds.query(
      `SELECT id FROM nphies_exchange_evidence WHERE "tenantId" = $1 AND body_enc LIKE 'enc:v1:%' AND id NOT IN (SELECT evidence_id FROM nphies_evidence_reencryptions) LIMIT 1`,
      [tenantId],
    );
    // the earlier test left the bad-hash row without a copy only when it still exists; create a fresh one if not
    const evidenceId =
      row?.id ??
      (await (async () => {
        const mid = await mkMessage(tenantId);
        return insertEvidence(
          tenantId,
          mid,
          'REQUEST',
          legacy().encrypt('{"x":1}'),
          '{"x":1}',
        );
      })());
    await expect(
      ds.query(
        `INSERT INTO nphies_evidence_reencryptions ("tenantId", evidence_id, body_enc, sha256) VALUES ($1, $2, 'enc:ev1:x:y:z:w', $3)`,
        [otherTenantId, evidenceId, '0'.repeat(64)],
      ),
    ).rejects.toThrow(/foreign key|violates/);
  });

  it('without any KEK it falls back to the legacy format (simulator and disabled mode only)', async () => {
    const c = cipherWith({});
    const mid = await mkMessage(tenantId);
    const ctx = { tenantId, messageId: mid, kind: 'REQUEST' };
    expect(c.configured).toBe(false);
    const enc = await c.encrypt('{"x":2}', ctx);
    expect(enc.startsWith('enc:v1:')).toBe(true);
    expect(await c.decrypt(enc, ctx)).toBe('{"x":2}');
  });

  it('refuses to start when an active data key exists but its KEK is not configured', async () => {
    await resetKeys();
    const a = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekA });
    const mid = await mkMessage(tenantId);
    await a.encrypt('{"x":3}', { tenantId, messageId: mid, kind: 'REQUEST' });
    const other = cipherWith({ NPHIES_EVIDENCE_LOCAL_KEK: kekB });
    await expect(
      other.encrypt('{"x":4}', { tenantId, messageId: mid, kind: 'REQUEST' }),
    ).rejects.toThrow(/KEK is not available/);
  });

  it('rejects a KEK of the wrong length at construction', () => {
    expect(() =>
      cipherWith({
        NPHIES_EVIDENCE_LOCAL_KEK: randomBytes(16).toString('base64'),
      }),
    ).toThrow(/32 bytes/);
  });

  describe('KMS wrapper (fake client; no AWS call)', () => {
    it('binds the purpose as encryption context on generate, wrap and unwrap', async () => {
      const seen: Array<{ cmd: string; ctx: unknown; key: unknown }> = [];
      const fake = {
        send: async (command: any) => {
          const name = command.constructor.name as string;
          const input = command.input;
          seen.push({
            cmd: name,
            ctx: input.EncryptionContext,
            key: input.KeyId,
          });
          if (name === 'GenerateDataKeyCommand') {
            const k = Buffer.alloc(32, 7);
            return {
              Plaintext: k,
              CiphertextBlob: Buffer.concat([Buffer.from('K:'), k]),
            };
          }
          if (name === 'EncryptCommand') {
            return {
              CiphertextBlob: Buffer.concat([
                Buffer.from('K:'),
                input.Plaintext,
              ]),
            };
          }
          return { Plaintext: input.CiphertextBlob.subarray(2) };
        },
      } as any;
      const w = new KmsEvidenceKeyWrapper(
        'alias/synthetic-test',
        undefined,
        () => fake,
      );
      const { plaintext, wrapped } = await w.generate();
      expect((await w.unwrap(wrapped)).equals(plaintext)).toBe(true);
      expect((await w.unwrap(await w.wrap(plaintext))).equals(plaintext)).toBe(
        true,
      );
      expect(seen.map((s) => s.cmd)).toEqual([
        'GenerateDataKeyCommand',
        'DecryptCommand',
        'EncryptCommand',
        'DecryptCommand',
      ]);
      for (const s of seen) {
        expect(s.ctx).toEqual({ purpose: EVIDENCE_KEY_PURPOSE });
        expect(s.key).toBe('alias/synthetic-test');
      }
    });
  });
});
