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
import { NphiesProviderProfile } from './NphiesProviderProfile';
import { Customer } from '../CRM/Customer';
import { InsuranceCoverage } from './InsuranceCoverage';
import { NphiesPayer } from './NphiesPayer';
import { NphiesMessage } from './NphiesMessage';

/**
 * A prior authorization request, one row per restatement version (data-model D2). The identifier is unique per tenant and environment.
 */
@Index('UQ_nphies_authorizations_id_tenant', ['id', 'tenantId'], {
  unique: true,
})
@Index(
  'UQ_nphies_authorizations_identifier',
  ['tenantId', 'environment', 'identifierSystem', 'identifierValue'],
  { unique: true },
)
@Index('IDX_nphies_authorizations_customer', ['tenantId', 'customerId'])
@Index('IDX_nphies_authorizations_pre_auth_ref', ['tenantId', 'preAuthRef'], {
  where: '"pre_auth_ref" IS NOT NULL',
})
@Check(
  'CHK_nphies_authorizations_environment',
  "\"environment\" IN ('simulated','oba','production')",
)
@Check(
  'CHK_nphies_authorizations_claim_type',
  "\"claim_type\" IN ('PROFESSIONAL','DENTAL','VISION')",
)
@Check(
  'CHK_nphies_authorizations_origin',
  "\"origin\" IN ('PROVIDER_REQUEST','PAYER_ADVANCED')",
)
@Check(
  'CHK_nphies_authorizations_status',
  "\"status\" IN ('DRAFT','READY','SUBMITTED','PENDING_AT_PAYER','PARTIALLY_PROCESSED','ADJUDICATED','INFO_REQUESTED','ERROR','OUTCOME_UNKNOWN','STALLED','CANCELLED','NULLIFIED')",
)
@Check('CHK_nphies_authorizations_version', '"version_no" >= 1')
@Check(
  'CHK_nphies_authorizations_snapshot_sha256',
  '"snapshot_sha256" IS NULL OR "snapshot_sha256" ~ \'^[0-9a-f]{64}$\'',
)
@Entity('nphies_authorizations')
export class NphiesAuthorization {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'branchId', nullable: true })
  branchId!: string | null;

  @Column({ type: 'uuid', name: 'provider_profile_id' })
  providerProfileId!: string;

  @Column({ type: 'uuid', name: 'customer_id' })
  customerId!: string;

  @Column({ type: 'uuid', name: 'coverage_id' })
  coverageId!: string;

  @Column({ type: 'uuid', name: 'payer_id' })
  payerId!: string;

  @Column({ type: 'varchar', length: 16, name: 'environment' })
  environment!: string;

  @Column({ type: 'int', name: 'version_no', default: 1 })
  versionNo!: number;

  /** Restatement chain (V2.7 section 7.3.1 Table 37). */
  @Column({ type: 'uuid', name: 'root_authorization_id', nullable: true })
  rootAuthorizationId!: string | null;

  @Column({ type: 'uuid', name: 'related_authorization_id', nullable: true })
  relatedAuthorizationId!: string | null;

  /** prior. */
  @Column({
    type: 'varchar',
    length: 16,
    name: 'related_relationship',
    nullable: true,
  })
  relatedRelationship!: string | null;

  /** PAYER_ADVANCED is an advanced authorization (V2.7 section 7.9); building it is scope-UNKNOWN (OQ-SCOPE-02). */
  @Column({
    type: 'varchar',
    length: 20,
    name: 'origin',
    default: 'PROVIDER_REQUEST',
  })
  origin!: string;

  /** use=authorization. Internal value; the NPHIES literal is PENDING OQ-TRM-03. */
  @Column({ type: 'varchar', length: 16, name: 'claim_type' })
  claimType!: string;

  @Column({ type: 'varchar', length: 255, name: 'identifier_system' })
  identifierSystem!: string;

  @Column({ type: 'varchar', length: 255, name: 'identifier_value' })
  identifierValue!: string;

  /** ClaimResponse.preAuthRef. Stable across restatements (V2.7 section 7.3.1). */
  @Column({
    type: 'varchar',
    length: 120,
    name: 'pre_auth_ref',
    nullable: true,
  })
  preAuthRef!: string | null;

  /**
   * Diagnoses, care team, supporting information and encounter of the request (codes and identifiers only). Written
   * while the row is DRAFT and frozen with the rest of the snapshot when it leaves DRAFT.
   */
  @Column({ type: 'jsonb', name: 'clinical', default: () => "'{}'" })
  clinical!: Record<string, unknown>;

  @Column({ type: 'timestamptz', name: 'snapshot_built_at', nullable: true })
  snapshotBuiltAt!: Date | null;

  @Column({ type: 'char', length: 64, name: 'snapshot_sha256', nullable: true })
  snapshotSha256!: string | null;

  @Column({ type: 'varchar', length: 24, name: 'status', default: 'DRAFT' })
  status!: string;

  @Column({ type: 'uuid', name: 'outbound_message_id', nullable: true })
  outboundMessageId!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_authorizations_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => Branch, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'branchId',
    foreignKeyConstraintName: 'FK_nphies_authorizations_branch',
  })
  branch?: Branch | null;

  @ManyToOne(() => NphiesProviderProfile, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn([
    {
      name: 'provider_profile_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_authorizations_provider_profile',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_authorizations_provider_profile',
    },
  ])
  providerProfile!: NphiesProviderProfile;

  @ManyToOne(() => Customer, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'customer_id',
    foreignKeyConstraintName: 'FK_nphies_authorizations_customer',
  })
  customer!: Customer;

  @ManyToOne(() => InsuranceCoverage, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'coverage_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_authorizations_coverage',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_authorizations_coverage',
    },
  ])
  coverage!: InsuranceCoverage;

  @ManyToOne(() => NphiesPayer, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'payer_id',
    foreignKeyConstraintName: 'FK_nphies_authorizations_payer',
  })
  payer!: NphiesPayer;

  @ManyToOne(() => NphiesAuthorization, {
    nullable: true,
    onDelete: 'RESTRICT',
  })
  @JoinColumn({
    name: 'root_authorization_id',
    foreignKeyConstraintName: 'FK_nphies_authorizations_root_authorization',
  })
  rootAuthorization?: NphiesAuthorization | null;

  @ManyToOne(() => NphiesAuthorization, {
    nullable: true,
    onDelete: 'RESTRICT',
  })
  @JoinColumn({
    name: 'related_authorization_id',
    foreignKeyConstraintName: 'FK_nphies_authorizations_related_authorization',
  })
  relatedAuthorization?: NphiesAuthorization | null;

  @ManyToOne(() => NphiesMessage, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'outbound_message_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_authorizations_outbound_message',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_authorizations_outbound_message',
    },
  ])
  outboundMessage?: NphiesMessage | null;
}
