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
import { Branch } from '../SaaS-Core/Branch';

/**
 * Provider profile of one tenant (and optionally one branch) in one NPHIES environment (data-model B1).
 */
@Index('UQ_nphies_provider_profiles_id_tenant', ['id', 'tenantId'], {
  unique: true,
})
@Index('UQ_nphies_provider_profiles_tenant_env', ['tenantId', 'environment'], {
  unique: true,
  where: '"branchId" IS NULL',
})
@Index(
  'UQ_nphies_provider_profiles_tenant_env_branch',
  ['tenantId', 'environment', 'branchId'],
  { unique: true, where: '"branchId" IS NOT NULL' },
)
@Index(
  'UQ_nphies_provider_profiles_licence',
  ['environment', 'licenceSystem', 'licenceValue'],
  { unique: true },
)
@Check(
  'CHK_nphies_provider_profiles_environment',
  "\"environment\" IN ('simulated','oba','production')",
)
@Check(
  'CHK_nphies_provider_profiles_status',
  "\"status\" IN ('DRAFT','REGISTERED','OBA_CERTIFIED','ACTIVATION_PENDING','ACTIVE','SUSPENDED')",
)
@Entity('nphies_provider_profiles')
export class NphiesProviderProfile {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  /** Set only if licences are per facility (OQ-PRV-01/02). */
  @Column({ type: 'uuid', name: 'branchId', nullable: true })
  branchId!: string | null;

  @Column({ type: 'varchar', length: 16, name: 'environment' })
  environment!: string;

  /** Used in MessageHeader.sender and source.endpoint. System value PENDING OQ-PRV-01. */
  @Column({ type: 'varchar', length: 255, name: 'licence_system' })
  licenceSystem!: string;

  @Column({ type: 'varchar', length: 120, name: 'licence_value' })
  licenceValue!: string;

  /** PENDING MISS-02. */
  @Column({
    type: 'varchar',
    length: 64,
    name: 'provider_type',
    nullable: true,
  })
  providerType!: string | null;

  @Column({ type: 'varchar', length: 255, name: 'display_name' })
  displayName!: string;

  /** Base URI for Claim.identifier.system. Convention PENDING OQ-IDM-01. */
  @Column({
    type: 'varchar',
    length: 255,
    name: 'claim_identifier_system',
    nullable: true,
  })
  claimIdentifierSystem!: string | null;

  @Column({
    type: 'varchar',
    length: 255,
    name: 'episode_identifier_system',
    nullable: true,
  })
  episodeIdentifierSystem!: string | null;

  @Column({
    type: 'varchar',
    length: 255,
    name: 'invoice_identifier_system',
    nullable: true,
  })
  invoiceIdentifierSystem!: string | null;

  @Column({ type: 'varchar', length: 24, name: 'status', default: 'DRAFT' })
  status!: string;

  /** Third switch (R-05). Default false; set only by an audited platform action with the Principle C evidence. */
  @Column({ type: 'boolean', name: 'production_enabled', default: false })
  productionEnabled!: boolean;

  /**
   * The clinic's own switch for this profile's scope (one branch, or the whole clinic when `branchId` is null).
   * Independent of `production_enabled` and of the tenant entitlement; the transmit guard re-reads all of them
   * at send time. Default false. Set only through `ProviderProfileService.setBranchEnabled` (audited).
   */
  @Column({ type: 'boolean', name: 'branch_enabled', default: false })
  branchEnabled!: boolean;

  /** References only (a Bundle id, an approval date). No secret and no document. */
  @Column({ type: 'jsonb', name: 'activation_evidence', default: () => "'{}'" })
  activationEvidence!: Record<string, unknown> | Record<string, unknown>[];

  /** OD-07. */
  @Column({
    type: 'varchar',
    length: 255,
    name: 'licence_issuing_authority',
    nullable: true,
  })
  licenceIssuingAuthority!: string | null;

  @Column({
    type: 'varchar',
    length: 255,
    name: 'licence_facility_name',
    nullable: true,
  })
  licenceFacilityName!: string | null;

  @Column({ type: 'date', name: 'licence_valid_from', nullable: true })
  licenceValidFrom!: string | null;

  @Column({ type: 'date', name: 'licence_valid_until', nullable: true })
  licenceValidUntil!: string | null;

  /** R-36. Set only by the audited platform action. Never by an upload. */
  @Column({ type: 'timestamptz', name: 'licence_verified_at', nullable: true })
  licenceVerifiedAt!: Date | null;

  @Column({ type: 'uuid', name: 'licence_verified_by_user_id', nullable: true })
  licenceVerifiedByUserId!: string | null;

  @Column({
    type: 'varchar',
    length: 255,
    name: 'licence_verification_ref',
    nullable: true,
  })
  licenceVerificationRef!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_provider_profiles_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => Branch, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'branchId',
    foreignKeyConstraintName: 'FK_nphies_provider_profiles_branch',
  })
  branch?: Branch | null;
}
