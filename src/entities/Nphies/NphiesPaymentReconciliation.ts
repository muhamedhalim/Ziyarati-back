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
import { NphiesPayer } from './NphiesPayer';
import { NphiesMessage } from './NphiesMessage';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

/**
 * The payer's payment advice (data-model D6). Never written to payments, refunds, Tap tables or treasury.
 */
@Index('UQ_nphies_payment_reconciliations_id_tenant', ['id', 'tenantId'], {
  unique: true,
})
@Index('UQ_nphies_payment_reconciliations_inbound', ['inboundMessageId'], {
  unique: true,
})
@Index(
  'IDX_nphies_payment_reconciliations_payment',
  ['tenantId', 'payerId', 'paymentIdentifier'],
  { where: '"payment_identifier" IS NOT NULL' },
)
@Index('IDX_nphies_payment_reconciliations_status', ['tenantId', 'status'])
@Check(
  'CHK_nphies_payment_reconciliations_environment',
  "\"environment\" IN ('simulated','oba','production')",
)
@Check(
  'CHK_nphies_payment_reconciliations_status',
  "\"status\" IN ('RECEIVED','QUARANTINED','ALLOCATED','MISMATCH','CLOSED_DUPLICATE','RECEIPT_CONFIRMED','RECEIPT_CONFIRMED_WITH_DIFFERENCE','NOTICE_SENT','NOTICE_ACKNOWLEDGED')",
)
@Check(
  'CHK_nphies_payment_reconciliations_resolution',
  "\"mismatch_resolution\" IS NULL OR \"mismatch_resolution\" IN ('ACCEPTED_WITH_REASON','HELD_FOR_PAYER','DUPLICATE_IGNORED')",
)
@Check(
  'CHK_nphies_payment_reconciliations_resolver',
  '"mismatch_resolution" IS NULL OR ("resolved_by_user_id" IS NOT NULL AND "resolved_at" IS NOT NULL)',
)
@Check(
  'CHK_nphies_payment_reconciliations_amount',
  '"payment_amount" >= 0 AND ("received_amount" IS NULL OR "received_amount" >= 0)',
)
@Check(
  'CHK_nphies_payment_reconciliations_confirmed',
  '"status" NOT IN (\'RECEIPT_CONFIRMED\',\'RECEIPT_CONFIRMED_WITH_DIFFERENCE\',\'NOTICE_SENT\',\'NOTICE_ACKNOWLEDGED\') OR ("bank_receipt_confirmed_by_user_id" IS NOT NULL AND "confirmed_at" IS NOT NULL AND "received_amount" IS NOT NULL)',
)
@Check(
  'CHK_nphies_payment_reconciliations_difference',
  '"status" <> \'RECEIPT_CONFIRMED_WITH_DIFFERENCE\' OR ("received_amount" <> "payment_amount" AND "confirmation_note" IS NOT NULL)',
)
@Check(
  'CHK_nphies_payment_reconciliations_exact',
  '"status" <> \'RECEIPT_CONFIRMED\' OR "received_amount" = "payment_amount"',
)
@Entity('nphies_payment_reconciliations')
export class NphiesPaymentReconciliation {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'provider_profile_id' })
  providerProfileId!: string;

  @Column({ type: 'uuid', name: 'payer_id' })
  payerId!: string;

  @Column({ type: 'uuid', name: 'inbound_message_id' })
  inboundMessageId!: string;

  @Column({ type: 'timestamptz', name: 'received_at', default: () => 'now()' })
  receivedAt!: Date;

  @Column({ type: 'varchar', length: 16, name: 'environment' })
  environment!: string;

  /** Element paths PENDING MISS-01 / OQ-FIN-01. */
  @Column({
    type: 'varchar',
    length: 255,
    name: 'payment_identifier',
    nullable: true,
  })
  paymentIdentifier!: string | null;

  @Column({ type: 'date', name: 'payment_date', nullable: true })
  paymentDate!: string | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'payment_amount',
    transformer: decimalTransformer,
  })
  paymentAmount!: number;

  @Column({ type: 'char', length: 3, name: 'currency' })
  currency!: string;

  @Column({ type: 'jsonb', name: 'period', nullable: true })
  period!: Record<string, unknown> | Record<string, unknown>[] | null;

  @Column({ type: 'varchar', length: 40, name: 'status', default: 'RECEIVED' })
  status!: string;

  /** kind (payment, early-fee, nphies-fee), amount, currency. Stored and shown, never netted automatically (R-22). */
  @Column({ type: 'jsonb', name: 'fee_components', default: '[]' })
  feeComponents!: Record<string, unknown> | Record<string, unknown>[];

  /** ALLOCATION_TOTAL, CURRENCY, OVER_ALLOCATION, DUPLICATE_ADVICE, BANK_RECEIPT_DIFFERS: expected, observed, detected_at. Amounts are never corrected. */
  @Column({ type: 'jsonb', name: 'mismatch_checks', default: '[]' })
  mismatchChecks!: Record<string, unknown> | Record<string, unknown>[];

  @Column({
    type: 'varchar',
    length: 24,
    name: 'mismatch_resolution',
    nullable: true,
  })
  mismatchResolution!: string | null;

  @Column({
    type: 'varchar',
    length: 64,
    name: 'resolution_reason_code',
    nullable: true,
  })
  resolutionReasonCode!: string | null;

  @Column({ type: 'text', name: 'resolution_note', nullable: true })
  resolutionNote!: string | null;

  @Column({ type: 'uuid', name: 'resolved_by_user_id', nullable: true })
  resolvedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'resolved_at', nullable: true })
  resolvedAt!: Date | null;

  @Column({
    type: 'uuid',
    name: 'bank_receipt_confirmed_by_user_id',
    nullable: true,
  })
  bankReceiptConfirmedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'confirmed_at', nullable: true })
  confirmedAt!: Date | null;

  @Column({ type: 'text', name: 'confirmation_note', nullable: true })
  confirmationNote!: string | null;

  /** The amount the clinic confirms it received. A value different from payment_amount raises BANK_RECEIPT_DIFFERS. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'received_amount',
    nullable: true,
    transformer: decimalTransformer,
  })
  receivedAmount!: number | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_payment_reconciliations_tenant',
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
        'FK_nphies_payment_reconciliations_provider_profile',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName:
        'FK_nphies_payment_reconciliations_provider_profile',
    },
  ])
  providerProfile!: NphiesProviderProfile;

  @ManyToOne(() => NphiesPayer, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'payer_id',
    foreignKeyConstraintName: 'FK_nphies_payment_reconciliations_payer',
  })
  payer!: NphiesPayer;

  @ManyToOne(() => NphiesMessage, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'inbound_message_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName:
        'FK_nphies_payment_reconciliations_inbound_message',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName:
        'FK_nphies_payment_reconciliations_inbound_message',
    },
  ])
  inboundMessage!: NphiesMessage;
}
