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
 * One eligibility check (data-model D1). Never polled; a re-check is a new row.
 */
@Index('UQ_nphies_eligibility_checks_id_tenant', ['id', 'tenantId'], {
  unique: true,
})
@Index('IDX_nphies_eligibility_checks_customer', [
  'tenantId',
  'customerId',
  'createdAt',
])
@Check(
  'CHK_nphies_eligibility_checks_environment',
  "\"environment\" IN ('simulated','oba','production')",
)
@Check(
  'CHK_nphies_eligibility_checks_purpose',
  "\"purpose\" IN ('discovery','validation','benefits')",
)
@Check(
  'CHK_nphies_eligibility_checks_status',
  "\"status\" IN ('DRAFT','SUBMITTED','COMPLETE','ERROR','OUTCOME_UNKNOWN')",
)
@Entity('nphies_eligibility_checks')
export class NphiesEligibilityCheck {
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

  @Column({ type: 'uuid', name: 'coverage_id', nullable: true })
  coverageId!: string | null;

  @Column({ type: 'uuid', name: 'payer_id' })
  payerId!: string;

  @Column({ type: 'varchar', length: 16, name: 'environment' })
  environment!: string;

  /** discovery, validation or benefits (V2.7 section 7.1 Table 36). Code literals PENDING MISS-02. */
  @Column({ type: 'varchar', length: 16, name: 'purpose' })
  purpose!: string;

  @Column({ type: 'date', name: 'service_date' })
  serviceDate!: string;

  /** newborn and transfer (V2.7 section 7.1.1). Building them is scope-UNKNOWN. */
  @Column({ type: 'jsonb', name: 'flags', default: () => "'{}'" })
  flags!: Record<string, unknown> | Record<string, unknown>[];

  @Column({ type: 'uuid', name: 'outbound_message_id', nullable: true })
  outboundMessageId!: string | null;

  @Column({ type: 'varchar', length: 20, name: 'status', default: 'DRAFT' })
  status!: string;

  /** Literals PENDING MISS-02. */
  @Column({ type: 'varchar', length: 64, name: 'outcome_code', nullable: true })
  outcomeCode!: string | null;

  /** extension-siteEligibility (V2.7 section 7.1.2.1). */
  @Column({
    type: 'varchar',
    length: 64,
    name: 'site_eligibility_code',
    nullable: true,
  })
  siteEligibilityCode!: string | null;

  @Column({ type: 'boolean', name: 'inforce', nullable: true })
  inforce!: boolean | null;

  /** Normalised benefit lines. Element paths PENDING MISS-01. */
  @Column({ type: 'jsonb', name: 'benefit_summary', nullable: true })
  benefitSummary!: Record<string, unknown> | Record<string, unknown>[] | null;

  /** Sanitized codes only. */
  @Column({
    type: 'text',
    array: true,
    name: 'error_codes',
    default: () => "'{}'",
  })
  errorCodes!: string[];

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_eligibility_checks_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => Branch, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'branchId',
    foreignKeyConstraintName: 'FK_nphies_eligibility_checks_branch',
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
      foreignKeyConstraintName: 'FK_nphies_eligibility_checks_provider_profile',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_eligibility_checks_provider_profile',
    },
  ])
  providerProfile!: NphiesProviderProfile;

  @ManyToOne(() => Customer, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'customer_id',
    foreignKeyConstraintName: 'FK_nphies_eligibility_checks_customer',
  })
  customer!: Customer;

  @ManyToOne(() => InsuranceCoverage, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'coverage_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_eligibility_checks_coverage',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_eligibility_checks_coverage',
    },
  ])
  coverage?: InsuranceCoverage | null;

  @ManyToOne(() => NphiesPayer, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'payer_id',
    foreignKeyConstraintName: 'FK_nphies_eligibility_checks_payer',
  })
  payer!: NphiesPayer;

  @ManyToOne(() => NphiesMessage, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'outbound_message_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_eligibility_checks_outbound_message',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_eligibility_checks_outbound_message',
    },
  ])
  outboundMessage?: NphiesMessage | null;
}
