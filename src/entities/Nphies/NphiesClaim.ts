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
import { decimalTransformer } from '../../common/transformers/decimal.transformer';
import { NphiesMessage } from './NphiesMessage';

/**
 * A claim snapshot (data-model D3). Branch is required: claim branch = appointment branch = profile branch.
 */
@Index('UQ_nphies_claims_id_tenant', ['id', 'tenantId'], { unique: true })
@Index(
  'UQ_nphies_claims_identifier',
  ['tenantId', 'environment', 'identifierSystem', 'identifierValue'],
  { unique: true },
)
@Index('IDX_nphies_claims_customer', ['tenantId', 'customerId'])
@Index(
  'IDX_nphies_claims_appointment',
  ['tenantId', 'appointmentId', 'claimType'],
  { where: '"appointment_id" IS NOT NULL' },
)
@Index('IDX_nphies_claims_episode', ['tenantId', 'episodeIdentifier'])
@Check(
  'CHK_nphies_claims_environment',
  "\"environment\" IN ('simulated','oba','production')",
)
@Check(
  'CHK_nphies_claims_claim_type',
  "\"claim_type\" IN ('PROFESSIONAL','DENTAL','VISION')",
)
@Check(
  'CHK_nphies_claims_status',
  "\"status\" IN ('DRAFT','READY','SUBMITTED','PENDING_AT_PAYER','PARTIALLY_PROCESSED','ADJUDICATED','INFO_REQUESTED','ERROR','OUTCOME_UNKNOWN','STALLED','CANCELLED','NULLIFIED','PAYMENT_ADVISED','PARTIALLY_SETTLED','SETTLED')",
)
@Check(
  'CHK_nphies_claims_accident_type',
  '"accident_type" IS NULL OR "accident_type" IN (\'WPA\',\'MVA\')',
)
@Check('CHK_nphies_claims_total', '"total_net" >= 0')
@Check(
  'CHK_nphies_claims_snapshot_sha256',
  '"snapshot_sha256" IS NULL OR "snapshot_sha256" ~ \'^[0-9a-f]{64}$\'',
)
@Entity('nphies_claims')
export class NphiesClaim {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'branchId' })
  branchId!: string;

  @Column({ type: 'uuid', name: 'provider_profile_id' })
  providerProfileId!: string;

  @Column({ type: 'uuid', name: 'customer_id' })
  customerId!: string;

  @Column({ type: 'uuid', name: 'coverage_id' })
  coverageId!: string;

  @Column({ type: 'uuid', name: 'payer_id' })
  payerId!: string;

  /** The existing appointment id. No foreign key, by design (history survives). */
  @Column({ type: 'uuid', name: 'appointment_id', nullable: true })
  appointmentId!: string | null;

  @Column({ type: 'varchar', length: 16, name: 'environment' })
  environment!: string;

  /** use=claim. Institutional and Pharmacy are excluded (owner decision). Literal PENDING OQ-TRM-03. */
  @Column({ type: 'varchar', length: 16, name: 'claim_type' })
  claimType!: string;

  @Column({ type: 'varchar', length: 255, name: 'identifier_system' })
  identifierSystem!: string;

  @Column({ type: 'varchar', length: 255, name: 'identifier_value' })
  identifierValue!: string;

  /** extension-episode, mandatory at Claim level (V2.7 section 7.4.2.1). Reused by follow-up claims of the same episode. */
  @Column({ type: 'varchar', length: 255, name: 'episode_identifier' })
  episodeIdentifier!: string;

  /** Claim.insurance.preAuthRef array; many-to-many with authorizations (V2.7 section 3.5). */
  @Column({
    type: 'text',
    array: true,
    name: 'pre_auth_refs',
    default: () => "'{}'",
  })
  preAuthRefs!: string[];

  /** A linked new claim; never an edit. */
  @Column({ type: 'uuid', name: 'related_claim_id', nullable: true })
  relatedClaimId!: string | null;

  @Column({
    type: 'varchar',
    length: 16,
    name: 'related_relationship',
    nullable: true,
  })
  relatedRelationship!: string | null;

  /** Sum of item nets (frozen). */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'total_net',
    transformer: decimalTransformer,
  })
  totalNet!: number;

  @Column({ type: 'char', length: 3, name: 'currency' })
  currency!: string;

  /** ksa-Encounter snapshot (V2.7 section 6.2.5). Class codes PENDING MISS-02. */
  @Column({ type: 'jsonb', name: 'encounter', nullable: true })
  encounter!: Record<string, unknown> | Record<string, unknown>[] | null;

  /** Practitioner identity and qualification (specialty), snapshotted. */
  @Column({ type: 'jsonb', name: 'care_team', nullable: true })
  careTeam!: Record<string, unknown> | Record<string, unknown>[] | null;

  /** Claim.accident: WPA or MVA (V2.7 section 6.3.12). The diagnosis lists that require it are PENDING MISS-02. */
  @Column({ type: 'varchar', length: 8, name: 'accident_type', nullable: true })
  accidentType!: string | null;

  @Column({ type: 'date', name: 'accident_date', nullable: true })
  accidentDate!: string | null;

  @Column({ type: 'timestamptz', name: 'snapshot_built_at', nullable: true })
  snapshotBuiltAt!: Date | null;

  /** Hash of the frozen domain snapshot. */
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
    foreignKeyConstraintName: 'FK_nphies_claims_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => Branch, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'branchId',
    foreignKeyConstraintName: 'FK_nphies_claims_branch',
  })
  branch!: Branch;

  @ManyToOne(() => NphiesProviderProfile, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn([
    {
      name: 'provider_profile_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_claims_provider_profile',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_claims_provider_profile',
    },
  ])
  providerProfile!: NphiesProviderProfile;

  @ManyToOne(() => Customer, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'customer_id',
    foreignKeyConstraintName: 'FK_nphies_claims_customer',
  })
  customer!: Customer;

  @ManyToOne(() => InsuranceCoverage, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'coverage_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_claims_coverage',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_claims_coverage',
    },
  ])
  coverage!: InsuranceCoverage;

  @ManyToOne(() => NphiesPayer, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'payer_id',
    foreignKeyConstraintName: 'FK_nphies_claims_payer',
  })
  payer!: NphiesPayer;

  @ManyToOne(() => NphiesClaim, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'related_claim_id',
    foreignKeyConstraintName: 'FK_nphies_claims_related_claim',
  })
  relatedClaim?: NphiesClaim | null;

  @ManyToOne(() => NphiesMessage, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'outbound_message_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_claims_outbound_message',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_claims_outbound_message',
    },
  ])
  outboundMessage?: NphiesMessage | null;
}
