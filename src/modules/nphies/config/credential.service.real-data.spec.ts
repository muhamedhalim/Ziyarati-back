/**
 * NPHIES spec 020, tasks T065, T067, T068 — credential upload, rotation and revocation against REAL Postgres.
 * Certificates are throwaway (generated per run, never committed). Synthetic tenants only; everything is removed.
 */
import { createPrivateKey, randomBytes, randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import { EncryptionService } from '../../../common/crypto/encryption.service';
import { AuditLog } from '../../../entities/Auth&RBAC/AuditLog';
import { NphiesProviderCredential } from '../../../entities/Nphies/NphiesProviderCredential';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { SeedDataSource } from '../../../seed/data-source';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import {
  createThrowawayPki,
  ThrowawayPki,
} from '../transport/__test-utils__/throwaway-certs';
import { makePkcs12 } from '../transport/__test-utils__/throwaway-pkcs12';
import {
  deleteTenantRows,
  removeSyntheticNphiesRows,
} from '../test-support/nphies-test-cleanup';
import {
  DEFAULT_RETIRED_GRACE_MS,
  NphiesCredentialService,
  parseCredential,
} from './credential.service';

describe('NphiesCredentialService', () => {
  let pki: ThrowawayPki;
  let ds: DataSource;
  let svc: NphiesCredentialService;
  const suffix = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let tenantA = '';
  let tenantB = '';
  let prodProfileA = '';
  let simProfileA = '';
  let prodProfileB = '';

  const mkTenant = async (tag: string) => {
    const slug = `nphies-cred-${tag}-${suffix}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`NPHIES cred ${tag}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };
  const mkProfile = async (tenantId: string, environment: string) =>
    (
      await ds.query(
        `INSERT INTO nphies_provider_profiles ("tenantId", environment, licence_system, licence_value, display_name)
         VALUES ($1, $2, 'https://example.invalid/sys', $3, 'Synthetic') RETURNING id`,
        [tenantId, environment, `CRED-${randomUUID().slice(0, 10)}`],
      )
    )[0].id as string;

  const upload = (
    tenantId: string,
    profileId: string,
    id = pki.client,
    passphrase?: string,
    keyPem?: string,
  ) =>
    svc.upload(tenantId, null, profileId, {
      certificatePem: id.certPem,
      privateKeyPem: keyPem ?? id.keyPem,
      passphrase,
    });

  beforeAll(async () => {
    pki = createThrowawayPki();
    ds = await SeedDataSource.initialize();
    const encryption = new EncryptionService(
      new ConfigService({
        CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
    );
    encryption.onModuleInit();
    svc = new NphiesCredentialService(
      ds.getRepository(NphiesProviderCredential),
      ds.getRepository(NphiesProviderProfile),
      encryption,
      new ActivityAuditService(ds.getRepository(AuditLog)),
      ds,
    );
    tenantA = await mkTenant('a');
    tenantB = await mkTenant('b');
    prodProfileA = await mkProfile(tenantA, 'production');
    simProfileA = await mkProfile(tenantA, 'simulated');
    prodProfileB = await mkProfile(tenantB, 'production');
  });

  afterAll(async () => {
    await removeSyntheticNphiesRows(ds, async (m) => {
      await deleteTenantRows(
        m,
        ['nphies_provider_credentials', 'nphies_provider_profiles'],
        tenantIds,
      );
      await m.query(`DELETE FROM audit_logs WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await m.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
    });
    await ds.destroy();
  });

  describe('parseCredential (pure)', () => {
    it('reads a matching pair and returns metadata and a fingerprint', () => {
      const p = parseCredential({
        certificatePem: pki.client.certPem,
        privateKeyPem: pki.client.keyPem,
      });
      expect(p.fingerprintSha256).toBe(pki.client.fingerprintSha256);
      expect(p.subject).toContain('synthetic-client');
      expect(p.privateKeyPem).toContain('BEGIN PRIVATE KEY');
    });

    it('rejects a mismatched pair', () => {
      expect(() =>
        parseCredential({
          certificatePem: pki.client.certPem,
          privateKeyPem: pki.server.keyPem,
        }),
      ).toThrow(/does not match/);
    });

    it('rejects an expired certificate', () => {
      const later = new Date(Date.now() + 5 * 24 * 3600 * 1000);
      expect(() =>
        parseCredential(
          {
            certificatePem: pki.client.certPem,
            privateKeyPem: pki.client.keyPem,
          },
          later,
        ),
      ).toThrow(/expired/);
    });

    it('rejects garbage without echoing it', () => {
      try {
        parseCredential({
          certificatePem: 'SECRET-LOOKING-TEXT',
          privateKeyPem: 'x',
        });
        throw new Error('should have thrown');
      } catch (e) {
        expect(JSON.stringify(e)).not.toContain('SECRET-LOOKING-TEXT');
      }
    });

    it('reads an encrypted key with its passphrase and exports it unencrypted', () => {
      const encrypted = createPrivateKey(pki.client.keyPem)
        .export({
          type: 'pkcs8',
          format: 'pem',
          cipher: 'aes-256-cbc',
          passphrase: 'synthetic-pass',
        })
        .toString();
      expect(() =>
        parseCredential({
          certificatePem: pki.client.certPem,
          privateKeyPem: encrypted,
        }),
      ).toThrow();
      const p = parseCredential({
        certificatePem: pki.client.certPem,
        privateKeyPem: encrypted,
        passphrase: 'synthetic-pass',
      });
      expect(p.privateKeyPem).not.toContain('ENCRYPTED');
    });
  });

  it('uploads PENDING, encrypts the key, and returns metadata only', async () => {
    const meta = await upload(tenantA, prodProfileA);
    expect(meta.state).toBe('PENDING');
    expect(meta.fingerprintSha256).toBe(pki.client.fingerprintSha256);
    expect(JSON.stringify(meta)).not.toContain('PRIVATE KEY');
    const [row] = await ds.query(
      `SELECT private_key_enc, certificate_chain_enc FROM nphies_provider_credentials WHERE id = $1`,
      [meta.id],
    );
    expect(row.private_key_enc).toMatch(/^enc:v1:/);
    expect(row.certificate_chain_enc).toMatch(/^enc:v1:/);
    expect(row.private_key_enc).not.toContain('PRIVATE KEY');
  });

  it('never stores the passphrase', async () => {
    const encrypted = createPrivateKey(pki.client.keyPem)
      .export({
        type: 'pkcs8',
        format: 'pem',
        cipher: 'aes-256-cbc',
        passphrase: 'PASSPHRASE-MARKER-XYZ',
      })
      .toString();
    const meta = await upload(
      tenantA,
      prodProfileA,
      pki.client,
      'PASSPHRASE-MARKER-XYZ',
      encrypted,
    );
    const rows = await ds.query(
      `SELECT * FROM nphies_provider_credentials WHERE id = $1`,
      [meta.id],
    );
    expect(JSON.stringify(rows)).not.toContain('PASSPHRASE-MARKER-XYZ');
    const logs = await ds.query(
      `SELECT * FROM audit_logs WHERE "tenantId" = $1`,
      [tenantA],
    );
    expect(JSON.stringify(logs)).not.toContain('PASSPHRASE-MARKER-XYZ');
    expect(JSON.stringify(logs)).not.toContain('PRIVATE KEY');
  });

  it('accepts a PKCS#12 container, stores it only as encrypted PEM, and never stores the container or its password', async () => {
    const p12 = makePkcs12({
      certPem: pki.client.certPem,
      keyPem: pki.client.keyPem,
      chainPems: [pki.caCertPem],
      password: 'P12-PASSWORD-MARKER-XYZ',
    });
    const meta = await svc.upload(tenantA, null, prodProfileA, {
      pkcs12: p12,
      passphrase: 'P12-PASSWORD-MARKER-XYZ',
    });
    expect(meta.fingerprintSha256).toBe(pki.client.fingerprintSha256);
    expect(meta.state).toBe('PENDING');
    const [row] = await ds.query(
      `SELECT * FROM nphies_provider_credentials WHERE id = $1`,
      [meta.id],
    );
    expect(row.private_key_enc).toMatch(/^enc:v1:/);
    expect(row.certificate_chain_enc).toMatch(/^enc:v1:/);
    const dump = JSON.stringify(row) + JSON.stringify(meta);
    expect(dump).not.toContain('P12-PASSWORD-MARKER-XYZ');
    expect(dump).not.toContain(p12.toString('base64'));
    expect(dump).not.toContain('PRIVATE KEY');
    const logs = await ds.query(
      `SELECT * FROM audit_logs WHERE "tenantId" = $1`,
      [tenantA],
    );
    expect(JSON.stringify(logs)).not.toContain('P12-PASSWORD-MARKER-XYZ');
    expect(JSON.stringify(logs)).not.toContain(p12.toString('base64'));

    // a wrong password stores nothing
    const count = async () =>
      (
        await ds.query(
          `SELECT count(*)::int AS n FROM nphies_provider_credentials WHERE "tenantId" = $1`,
          [tenantA],
        )
      )[0].n;
    const before = await count();
    await expect(
      svc.upload(tenantA, null, prodProfileA, {
        pkcs12: p12,
        passphrase: 'not-the-password',
      }),
    ).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_CREDENTIAL_INVALID' },
    });
    expect(await count()).toBe(before);
  });

  it('rejects a mismatched pair and a simulated profile, and another tenant profile', async () => {
    await expect(
      svc.upload(tenantA, null, prodProfileA, {
        certificatePem: pki.client.certPem,
        privateKeyPem: pki.server.keyPem,
      }),
    ).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_CREDENTIAL_KEY_MISMATCH' },
    });
    await expect(upload(tenantA, simProfileA)).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_CREDENTIAL_NOT_APPLICABLE' },
    });
    await expect(upload(tenantA, prodProfileB)).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_PROFILE_NOT_FOUND' },
    });
  });

  it('activate then rotate: one ACTIVE at a time, the previous becomes RETIRED, and the key is wiped after the grace', async () => {
    const t = await mkTenant('rot');
    const p = await mkProfile(t, 'production');
    const first = await upload(t, p);
    expect((await svc.activate(t, null, first.id)).state).toBe('ACTIVE');
    const live = await svc.resolveForTransmit(t, p);
    expect(live?.fingerprintSha256).toBe(pki.client.fingerprintSha256);
    expect(live?.environment).toBe('production');

    const second = await upload(
      t,
      p,
      pki.clientWithSubject('synthetic-matching-licence'),
    );
    // while the second is PENDING the first is still the one that transmits
    expect((await svc.resolveForTransmit(t, p))?.fingerprintSha256).toBe(
      pki.client.fingerprintSha256,
    );
    await svc.activate(t, null, second.id);

    const states = await ds.query(
      `SELECT id, state FROM nphies_provider_credentials WHERE "tenantId" = $1 ORDER BY created_at`,
      [t],
    );
    expect(states.map((s: any) => s.state)).toEqual(['RETIRED', 'ACTIVE']);
    expect((await svc.resolveForTransmit(t, p))?.fingerprintSha256).toBe(
      pki.clientWithSubject('synthetic-matching-licence').fingerprintSha256,
    );

    // inside the grace the retired key is still present
    expect(await svc.wipeRetired(new Date(), DEFAULT_RETIRED_GRACE_MS)).toBe(0);
    // after the grace it is wiped; the ACTIVE one is untouched
    const wiped = await svc.wipeRetired(
      new Date(Date.now() + DEFAULT_RETIRED_GRACE_MS + 60_000),
    );
    expect(wiped).toBeGreaterThanOrEqual(1);
    const after = await ds.query(
      `SELECT state, private_key_enc IS NULL AS wiped FROM nphies_provider_credentials WHERE "tenantId" = $1 ORDER BY created_at`,
      [t],
    );
    expect(after).toEqual([
      { state: 'RETIRED', wiped: true },
      { state: 'ACTIVE', wiped: false },
    ]);
  });

  it('refuses to activate a credential that is not PENDING, or one of another tenant', async () => {
    const t = await mkTenant('act');
    const p = await mkProfile(t, 'production');
    const c = await upload(t, p);
    await svc.activate(t, null, c.id);
    await expect(svc.activate(t, null, c.id)).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_CREDENTIAL_STATE' },
    });
    const other = await upload(
      t,
      p,
      pki.clientWithSubject('synthetic-other-licence'),
    );
    await expect(svc.activate(tenantB, null, other.id)).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_CREDENTIAL_NOT_FOUND' },
    });
  });

  it('revoke sets state REVOKED and wipes key and chain at once, with an audit event', async () => {
    const t = await mkTenant('rev');
    const p = await mkProfile(t, 'production');
    const c = await upload(t, p);
    await svc.activate(t, null, c.id);
    const revoked = await svc.revoke(t, null, c.id, 'KEY_COMPROMISE');
    expect(revoked.state).toBe('REVOKED');
    const [row] = await ds.query(
      `SELECT state, private_key_enc, certificate_chain_enc, revocation_reason FROM nphies_provider_credentials WHERE id = $1`,
      [c.id],
    );
    expect(row).toEqual({
      state: 'REVOKED',
      private_key_enc: null,
      certificate_chain_enc: null,
      revocation_reason: 'KEY_COMPROMISE',
    });
    expect(await svc.resolveForTransmit(t, p)).toBeNull();
    const audit = await ds.query(
      `SELECT action, new_values FROM audit_logs WHERE "tenantId" = $1 AND action = 'nphies.credential.revoke'`,
      [t],
    );
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).toContain(pki.client.fingerprintSha256);
    expect(JSON.stringify(audit)).not.toContain('PRIVATE KEY');
  });

  it('revoke is tenant scoped, but the platform route derives the tenant from the credential', async () => {
    const t = await mkTenant('rev2');
    const p = await mkProfile(t, 'production');
    const c = await upload(t, p);
    await expect(
      svc.revoke(tenantB, null, c.id, 'KEY_COMPROMISE'),
    ).rejects.toMatchObject({
      publicContext: { reason: 'NPHIES_CREDENTIAL_NOT_FOUND' },
    });
    expect(
      (await svc.revokeByPlatform(null, c.id, 'EXPIRED_REPLACED')).state,
    ).toBe('REVOKED');
    await expect(
      svc.revokeByPlatform(null, c.id, 'lower case'),
    ).rejects.toBeDefined();
  });

  it('lists metadata only, tenant scoped', async () => {
    const list = await svc.list(tenantA, prodProfileA);
    expect(list.length).toBeGreaterThan(0);
    expect(JSON.stringify(list)).not.toContain('enc:v1');
    expect(await svc.list(tenantB, prodProfileA)).toEqual([]);
  });
});
