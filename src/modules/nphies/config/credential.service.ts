import { X509Certificate, createPrivateKey } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { EncryptionService } from '../../../common/crypto/encryption.service';
import { ErrorCode } from '../../../common/errors';
import { NphiesProviderCredential } from '../../../entities/Nphies/NphiesProviderCredential';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { isUuid, NPHIES_REASON, nphiesError } from '../nphies.errors';
import type { NphiesClientCredential } from '../transport/nphies-gateway.provider.interface';
import { openPkcs12 } from './pkcs12-reader';

/** Audit actions (additive, Principle XX). Only the fingerprint is ever recorded, never key material. */
export const NPHIES_CREDENTIAL_AUDIT = {
  UPLOADED: 'nphies.credential.upload',
  ACTIVATED: 'nphies.credential.activate',
  REVOKED: 'nphies.credential.revoke',
  RETIRED_WIPED: 'nphies.credential.retired_wiped',
} as const;

/**
 * How long a retired credential keeps its key so in-flight sends finish. An operational default, NOT an NPHIES
 * rule (none is known); the owner may change it.
 */
export const DEFAULT_RETIRED_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Either a PEM pair (`certificatePem` + `privateKeyPem`) or one PKCS#12 container (`pkcs12`), never both.
 */
export interface CredentialUpload {
  /** Leaf certificate first, then any chain certificates (PEM). */
  certificatePem?: string;
  /** PEM private key, optionally encrypted. */
  privateKeyPem?: string;
  /** A PKCS#12 (.p12 / .pfx) container instead of the PEM pair. RSA keys only; see pkcs12-reader.ts. */
  pkcs12?: Buffer;
  /** Used once to read an encrypted PEM key or to open the PKCS#12 container, then discarded. Never stored, logged or returned. */
  passphrase?: string;
}

export interface ParsedCredential {
  certificatePem: string;
  /** Unencrypted PKCS#8 PEM, to be encrypted at rest immediately. */
  privateKeyPem: string;
  subject: string;
  issuer: string;
  serialNumber: string;
  fingerprintSha256: string;
  notBefore: Date;
  notAfter: Date;
}

/** What an API may return about a credential: metadata only. */
export interface CredentialMetadata {
  id: string;
  providerProfileId: string;
  environment: string;
  state: string;
  subject: string | null;
  issuer: string | null;
  serialNumber: string | null;
  fingerprintSha256: string | null;
  notBefore: Date | null;
  notAfter: Date | null;
  activatedAt: Date | null;
  retiredAt: Date | null;
  revokedAt: Date | null;
}

const CERT_BLOCK =
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/** Pure: parses and checks a PEM pair. Throws a client-safe error; never echoes the input. */
export function parseCredential(
  rawInput: CredentialUpload,
  now: Date = new Date(),
): ParsedCredential {
  const input = resolveUpload(rawInput);
  const blocks = input.certificatePem.match(CERT_BLOCK);
  if (!blocks || blocks.length === 0) {
    throw nphiesError(
      ErrorCode.BAD_REQUEST,
      NPHIES_REASON.CREDENTIAL_INVALID,
      'The certificate is not a PEM certificate.',
    );
  }
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(blocks[0]);
  } catch {
    throw nphiesError(
      ErrorCode.BAD_REQUEST,
      NPHIES_REASON.CREDENTIAL_INVALID,
      'The certificate could not be read.',
    );
  }
  let key;
  try {
    key = createPrivateKey({
      key: input.privateKeyPem,
      passphrase: input.passphrase,
    });
  } catch {
    throw nphiesError(
      ErrorCode.BAD_REQUEST,
      NPHIES_REASON.CREDENTIAL_INVALID,
      'The private key could not be read. Check the key and the passphrase.',
    );
  }
  if (!leaf.checkPrivateKey(key)) {
    throw nphiesError(
      ErrorCode.BAD_REQUEST,
      NPHIES_REASON.CREDENTIAL_KEY_MISMATCH,
      'The private key does not match the certificate.',
    );
  }
  const notBefore = new Date(leaf.validFrom);
  const notAfter = new Date(leaf.validTo);
  if (notAfter.getTime() < now.getTime()) {
    throw nphiesError(
      ErrorCode.BAD_REQUEST,
      NPHIES_REASON.CREDENTIAL_EXPIRED,
      'The certificate has expired.',
    );
  }
  return {
    certificatePem: blocks.join('\n'),
    privateKeyPem: key.export({ type: 'pkcs8', format: 'pem' }).toString(),
    subject: leaf.subject.replace(/\n/g, ', ').slice(0, 500),
    issuer: leaf.issuer.replace(/\n/g, ', ').slice(0, 500),
    serialNumber: leaf.serialNumber.slice(0, 120),
    fingerprintSha256: leaf.fingerprint256.replace(/:/g, '').toLowerCase(),
    notBefore,
    notAfter,
  };
}

/** Normalises either form to a PEM pair. A PKCS#12 container comes out with an unencrypted key and no passphrase. */
function resolveUpload(input: CredentialUpload): {
  certificatePem: string;
  privateKeyPem: string;
  passphrase?: string;
} {
  if (input.pkcs12) {
    if (input.certificatePem || input.privateKeyPem) {
      throw nphiesError(
        ErrorCode.BAD_REQUEST,
        NPHIES_REASON.CREDENTIAL_INVALID,
        'Send either a PKCS#12 bundle or a PEM certificate and key, not both.',
      );
    }
    const opened = openPkcs12(input.pkcs12, input.passphrase);
    return {
      certificatePem: opened.certificatePem,
      privateKeyPem: opened.privateKeyPem,
    };
  }
  if (!input.certificatePem || !input.privateKeyPem) {
    throw nphiesError(
      ErrorCode.BAD_REQUEST,
      NPHIES_REASON.CREDENTIAL_INVALID,
      'Send a PKCS#12 bundle or a PEM certificate and key.',
    );
  }
  return {
    certificatePem: input.certificatePem,
    privateKeyPem: input.privateKeyPem,
    passphrase: input.passphrase,
  };
}

function metadata(c: NphiesProviderCredential): CredentialMetadata {
  return {
    id: c.id,
    providerProfileId: c.providerProfileId,
    environment: c.environment,
    state: c.state,
    subject: c.subject,
    issuer: c.issuer,
    serialNumber: c.serialNumber,
    fingerprintSha256: c.fingerprintSha256,
    notBefore: c.notBefore,
    notAfter: c.notAfter,
    activatedAt: c.activatedAt,
    retiredAt: c.retiredAt,
    revokedAt: c.revokedAt,
  };
}

/**
 * Client-certificate credentials of provider profiles (spec 020, tasks T065, T067, T068).
 *
 * A PEM pair or a PKCS#12 container (RSA keys; see `pkcs12-reader.ts`) is accepted; both end in the same checks
 * (key matches certificate, not expired) and the same encrypted-at-rest form. Every tenant read is scoped
 * by a tenant id the caller takes from `TenantContextService`, never from request input.
 *
 * Secrets: the private key and chain are encrypted (`enc:v1`) before the row is written, are never returned and
 * never logged. A passphrase is used once to read an encrypted key and is discarded. The unencrypted key lives
 * only in memory.
 */
@Injectable()
export class NphiesCredentialService {
  constructor(
    @InjectRepository(NphiesProviderCredential)
    private readonly credentials: Repository<NphiesProviderCredential>,
    @InjectRepository(NphiesProviderProfile)
    private readonly profiles: Repository<NphiesProviderProfile>,
    private readonly encryption: EncryptionService,
    private readonly audit: ActivityAuditService,
    private readonly dataSource: DataSource,
  ) {}

  async upload(
    tenantId: string,
    actorUserId: string | null,
    providerProfileId: string,
    input: CredentialUpload,
  ): Promise<CredentialMetadata> {
    if (!isUuid(providerProfileId)) throw this.profileNotFound();
    const profile = await this.profiles.findOne({
      where: { id: providerProfileId, tenantId },
    });
    if (!profile) throw this.profileNotFound();
    if (profile.environment === 'simulated') {
      throw nphiesError(
        ErrorCode.UNPROCESSABLE_ENTITY,
        NPHIES_REASON.CREDENTIAL_NOT_APPLICABLE,
        'A simulated profile does not use a client certificate.',
      );
    }
    const parsed = parseCredential(input);
    // Both columns are registered in credentials-reencrypt.ts (CREDENTIAL_COLUMNS), so a key rotation re-encrypts them.
    const sealedChain = this.encryption.encrypt(parsed.certificatePem);
    const sealedKey = this.encryption.encrypt(parsed.privateKeyPem);
    const saved = await this.credentials.save(
      this.credentials.create({
        tenantId,
        providerProfileId,
        environment: profile.environment,
        state: 'PENDING',
        certificateChainEnc: sealedChain,
        privateKeyEnc: sealedKey,
        subject: parsed.subject,
        issuer: parsed.issuer,
        serialNumber: parsed.serialNumber,
        fingerprintSha256: parsed.fingerprintSha256,
        notBefore: parsed.notBefore,
        notAfter: parsed.notAfter,
        uploadedByUserId: actorUserId,
      }),
    );
    await this.audit.record({
      tenantId,
      action: NPHIES_CREDENTIAL_AUDIT.UPLOADED,
      entityType: 'NphiesProviderCredential',
      entityId: saved.id,
      actorUserId,
      branchId: profile.branchId,
      entityLabel: profile.displayName,
      after: {
        fingerprintSha256: saved.fingerprintSha256,
        environment: saved.environment,
      },
    });
    return metadata(saved);
  }

  /** PENDING becomes ACTIVE and the previous ACTIVE becomes RETIRED, atomically (one active at a time). */
  async activate(
    tenantId: string,
    actorUserId: string | null,
    credentialId: string,
  ): Promise<CredentialMetadata> {
    if (!isUuid(credentialId)) throw this.credentialNotFound();
    const now = new Date();
    const activated = await this.dataSource.transaction(async (m) => {
      const repo = m.getRepository(NphiesProviderCredential);
      const target = await repo.findOne({
        where: { id: credentialId, tenantId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!target) throw this.credentialNotFound();
      if (target.state !== 'PENDING') {
        throw nphiesError(
          ErrorCode.CONFLICT,
          NPHIES_REASON.CREDENTIAL_STATE,
          `Only a pending credential can be activated; this one is ${target.state}.`,
        );
      }
      if (target.notAfter && target.notAfter.getTime() < now.getTime()) {
        throw nphiesError(
          ErrorCode.BAD_REQUEST,
          NPHIES_REASON.CREDENTIAL_EXPIRED,
          'The certificate has expired.',
        );
      }
      await repo
        .createQueryBuilder()
        .update()
        .set({ state: 'RETIRED', retiredAt: now })
        .where(
          '"provider_profile_id" = :p AND "tenantId" = :t AND "state" = \'ACTIVE\'',
          { p: target.providerProfileId, t: tenantId },
        )
        .execute();
      target.state = 'ACTIVE';
      target.activatedAt = now;
      target.activatedByUserId = actorUserId;
      return repo.save(target);
    });
    await this.audit.record({
      tenantId,
      action: NPHIES_CREDENTIAL_AUDIT.ACTIVATED,
      entityType: 'NphiesProviderCredential',
      entityId: activated.id,
      actorUserId,
      after: { fingerprintSha256: activated.fingerprintSha256 },
    });
    return metadata(activated);
  }

  /** REVOKED at once: the key and the chain are set to NULL in the same statement. */
  async revoke(
    tenantId: string,
    actorUserId: string | null,
    credentialId: string,
    reasonCode: string,
  ): Promise<CredentialMetadata> {
    if (!isUuid(credentialId)) throw this.credentialNotFound();
    const cred = await this.credentials.findOne({
      where: { id: credentialId, tenantId },
    });
    if (!cred) throw this.credentialNotFound();
    return this.doRevoke(cred, actorUserId, reasonCode);
  }

  /** Platform: the tenant is derived from the credential, because a super admin acts across tenants. */
  async revokeByPlatform(
    actorUserId: string | null,
    credentialId: string,
    reasonCode: string,
  ): Promise<CredentialMetadata> {
    if (!isUuid(credentialId)) throw this.credentialNotFound();
    const cred = await this.credentials.findOne({
      where: { id: credentialId },
    });
    if (!cred) throw this.credentialNotFound();
    return this.doRevoke(cred, actorUserId, reasonCode);
  }

  private async doRevoke(
    cred: NphiesProviderCredential,
    actorUserId: string | null,
    reasonCode: string,
  ) {
    if (!/^[A-Z0-9_]{2,64}$/.test(reasonCode)) {
      throw nphiesError(
        ErrorCode.BAD_REQUEST,
        NPHIES_REASON.CREDENTIAL_INVALID,
        'The reason must be a code (A-Z, 0-9, underscore).',
      );
    }
    if (cred.state === 'REVOKED') return metadata(cred);
    const now = new Date();
    cred.state = 'REVOKED';
    cred.privateKeyEnc = null;
    cred.certificateChainEnc = null;
    cred.revokedAt = now;
    cred.revokedByUserId = actorUserId;
    cred.revocationReason = reasonCode;
    const saved = await this.credentials.save(cred);
    await this.audit.record({
      tenantId: cred.tenantId,
      action: NPHIES_CREDENTIAL_AUDIT.REVOKED,
      entityType: 'NphiesProviderCredential',
      entityId: saved.id,
      actorUserId,
      after: { fingerprintSha256: saved.fingerprintSha256, reason: reasonCode },
    });
    return metadata(saved);
  }

  /** Wipes the key of every retired credential whose grace period has passed. Returns how many were wiped. */
  async wipeRetired(
    now: Date = new Date(),
    graceMs: number = DEFAULT_RETIRED_GRACE_MS,
  ): Promise<number> {
    const cutoff = new Date(now.getTime() - graceMs);
    const res = await this.credentials
      .createQueryBuilder()
      .update()
      .set({ privateKeyEnc: null, certificateChainEnc: null })
      .where(
        '"state" = \'RETIRED\' AND "retired_at" <= :cutoff AND ("private_key_enc" IS NOT NULL OR "certificate_chain_enc" IS NOT NULL)',
        { cutoff },
      )
      .execute();
    return res.affected ?? 0;
  }

  async list(
    tenantId: string,
    providerProfileId: string,
  ): Promise<CredentialMetadata[]> {
    if (!isUuid(providerProfileId)) return [];
    const rows = await this.credentials.find({
      where: { tenantId, providerProfileId },
      order: { createdAt: 'DESC' },
    });
    return rows.map(metadata);
  }

  /** For the worker only: the ACTIVE credential decrypted in memory, or null. Never serialised. */
  async resolveForTransmit(
    tenantId: string,
    providerProfileId: string,
  ): Promise<NphiesClientCredential | null> {
    const c = await this.credentials.findOne({
      where: { tenantId, providerProfileId, state: 'ACTIVE' },
    });
    if (
      !c ||
      !c.privateKeyEnc ||
      !c.certificateChainEnc ||
      !c.fingerprintSha256
    )
      return null;
    if (c.environment !== 'oba' && c.environment !== 'production') return null;
    return {
      environment: c.environment,
      certificatePem: this.encryption.decrypt(c.certificateChainEnc),
      privateKeyPem: this.encryption.decrypt(c.privateKeyEnc),
      fingerprintSha256: c.fingerprintSha256,
    };
  }

  private profileNotFound() {
    return nphiesError(
      ErrorCode.NOT_FOUND,
      NPHIES_REASON.PROFILE_NOT_FOUND,
      'Provider profile not found.',
    );
  }
  private credentialNotFound() {
    return nphiesError(
      ErrorCode.NOT_FOUND,
      NPHIES_REASON.CREDENTIAL_NOT_FOUND,
      'Credential not found.',
    );
  }
}
