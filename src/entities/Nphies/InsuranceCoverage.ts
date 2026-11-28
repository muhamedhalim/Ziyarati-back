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
import { Customer } from '../CRM/Customer';
import { NphiesPayer } from './NphiesPayer';
import { encryptedFieldTransformer } from '../../common/crypto/field-cipher.registry';

/**
 * A beneficiary's insurance coverage (data-model C2). The member id is encrypted (enc:v2) with a tenant-scoped blind index.
 */
@Index('UQ_insurance_coverages_id_tenant', ['id', 'tenantId'], { unique: true })
@Index('IDX_insurance_coverages_customer', ['tenantId', 'customerId'])
@Index('IDX_insurance_coverages_member_bidx', ['tenantId', 'memberIdBidx'], {
  where: '"member_id_bidx" IS NOT NULL',
})
@Check(
  'CHK_insurance_coverages_status',
  "\"status\" IN ('ACTIVE','INACTIVE','UNVERIFIED')",
)
@Check(
  'CHK_insurance_coverages_source',
  "\"source\" IN ('MANUAL','ELIGIBILITY')",
)
@Check(
  'CHK_insurance_coverages_period',
  '"period_end" IS NULL OR "period_start" IS NULL OR "period_end" >= "period_start"',
)
@Entity('insurance_coverages')
export class InsuranceCoverage {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'customer_id' })
  customerId!: string;

  @Column({ type: 'uuid', name: 'payer_id' })
  payerId!: string;

  /** ENC-ID: enc:v2 through FieldEncryptionService when FIELD_ENCRYPTION_MODE=on. */
  @Column({
    type: 'text',
    name: 'member_id_enc',
    transformer: encryptedFieldTransformer,
  })
  memberIdEnc!: string;

  /** Tenant-scoped HMAC blind index of the member id; NULL while encryption is off. */
  @Column({
    type: 'varchar',
    length: 80,
    name: 'member_id_bidx',
    nullable: true,
  })
  memberIdBidx!: string | null;

  /** Element names PENDING MISS-01 (Coverage profile, V2.7 section 9.14). */
  @Column({
    type: 'varchar',
    length: 120,
    name: 'policy_number',
    nullable: true,
  })
  policyNumber!: string | null;

  @Column({ type: 'varchar', length: 120, name: 'class_code', nullable: true })
  classCode!: string | null;

  @Column({ type: 'varchar', length: 120, name: 'network', nullable: true })
  network!: string | null;

  /** PENDING MISS-02. */
  @Column({
    type: 'varchar',
    length: 64,
    name: 'relationship_to_subscriber',
    nullable: true,
  })
  relationshipToSubscriber!: string | null;

  /** ksa-Patient Resource Subscriber (V2.7 section 6.2.5). */
  @Column({ type: 'uuid', name: 'subscriber_customer_id', nullable: true })
  subscriberCustomerId!: string | null;

  @Column({ type: 'date', name: 'period_start', nullable: true })
  periodStart!: string | null;

  @Column({ type: 'date', name: 'period_end', nullable: true })
  periodEnd!: string | null;

  @Column({
    type: 'varchar',
    length: 16,
    name: 'status',
    default: 'UNVERIFIED',
  })
  status!: string;

  @Column({ type: 'varchar', length: 16, name: 'source', default: 'MANUAL' })
  source!: string;

  /** The eligibility check that last verified this coverage. Linked once D1 exists (T036). */
  @Column({ type: 'uuid', name: 'last_eligibility_check_id', nullable: true })
  lastEligibilityCheckId!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_insurance_coverages_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => Customer, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'customer_id',
    foreignKeyConstraintName: 'FK_insurance_coverages_customer',
  })
  customer!: Customer;

  @ManyToOne(() => NphiesPayer, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'payer_id',
    foreignKeyConstraintName: 'FK_insurance_coverages_payer',
  })
  payer!: NphiesPayer;

  @ManyToOne(() => Customer, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'subscriber_customer_id',
    foreignKeyConstraintName: 'FK_insurance_coverages_subscriber_customer',
  })
  subscriberCustomer?: Customer | null;
}
