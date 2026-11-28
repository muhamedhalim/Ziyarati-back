import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { NphiesProviderProfile } from './NphiesProviderProfile';

/**
 * A client certificate credential of one provider profile (data-model B2). Secret columns are encrypted at rest.
 */
@Index('UQ_nphies_provider_credentials_one_active', ['providerProfileId'], {
  unique: true,
  where: '"state" = \'ACTIVE\'',
})
@Index('IDX_nphies_provider_credentials_expiry', ['tenantId', 'notAfter'])
@Check(
  'CHK_nphies_provider_credentials_environment',
  "\"environment\" IN ('simulated','oba','production')",
)
@Check(
  'CHK_nphies_provider_credentials_state',
  "\"state\" IN ('PENDING','ACTIVE','RETIRED','REVOKED')",
)
@Check(
  'CHK_nphies_provider_credentials_encrypted',
  '("private_key_enc" IS NULL OR "private_key_enc" LIKE \'enc:v1:%\') AND ("certificate_chain_enc" IS NULL OR "certificate_chain_enc" LIKE \'enc:v1:%\')',
)
@Check(
  'CHK_nphies_provider_credentials_revoked_wiped',
  '"state" <> \'REVOKED\' OR ("private_key_enc" IS NULL AND "certificate_chain_enc" IS NULL)',
)
@Entity('nphies_provider_credentials')
export class NphiesProviderCredential {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'provider_profile_id' })
  providerProfileId!: string;

  @Column({ type: 'varchar', length: 16, name: 'environment' })
  environment!: string;

  @Column({ type: 'varchar', length: 16, name: 'state', default: 'PENDING' })
  state!: string;

  /** ENC-CRED (enc:v1). Never returned by the API. */
  @Column({ type: 'text', name: 'certificate_chain_enc', nullable: true })
  certificateChainEnc!: string | null;

  /** ENC-CRED (enc:v1). Never returned. Wiped after the retirement grace period, at once on revocation. */
  @Column({ type: 'text', name: 'private_key_enc', nullable: true })
  privateKeyEnc!: string | null;

  @Column({ type: 'varchar', length: 500, name: 'subject', nullable: true })
  subject!: string | null;

  @Column({ type: 'varchar', length: 500, name: 'issuer', nullable: true })
  issuer!: string | null;

  @Column({
    type: 'varchar',
    length: 120,
    name: 'serial_number',
    nullable: true,
  })
  serialNumber!: string | null;

  @Column({
    type: 'char',
    length: 64,
    name: 'fingerprint_sha256',
    nullable: true,
  })
  fingerprintSha256!: string | null;

  @Column({ type: 'timestamptz', name: 'not_before', nullable: true })
  notBefore!: Date | null;

  @Column({ type: 'timestamptz', name: 'not_after', nullable: true })
  notAfter!: Date | null;

  @Column({ type: 'uuid', name: 'uploaded_by_user_id', nullable: true })
  uploadedByUserId!: string | null;

  @Column({ type: 'uuid', name: 'activated_by_user_id', nullable: true })
  activatedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'activated_at', nullable: true })
  activatedAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'retired_at', nullable: true })
  retiredAt!: Date | null;

  @Column({ type: 'uuid', name: 'revoked_by_user_id', nullable: true })
  revokedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'revoked_at', nullable: true })
  revokedAt!: Date | null;

  /** A code, never free text with secrets. */
  @Column({
    type: 'varchar',
    length: 64,
    name: 'revocation_reason',
    nullable: true,
  })
  revocationReason!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_provider_credentials_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesProviderProfile, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn([
    {
      name: 'provider_profile_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName:
        'FK_nphies_provider_credentials_provider_profile',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName:
        'FK_nphies_provider_credentials_provider_profile',
    },
  ])
  providerProfile!: NphiesProviderProfile;
}
