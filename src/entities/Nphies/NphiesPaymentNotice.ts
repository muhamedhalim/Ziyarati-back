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
import { NphiesPaymentReconciliation } from './NphiesPaymentReconciliation';
import { NphiesMessage } from './NphiesMessage';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

/**
 * The PaymentNotice sent after the clinic confirmed the bank receipt (data-model D7). One notice per reconciliation.
 */
@Index('UQ_nphies_payment_notices_reconciliation', ['reconciliationId'], {
  unique: true,
})
@Check(
  'CHK_nphies_payment_notices_status',
  "\"status\" IN ('DRAFT','SENT','ACKNOWLEDGED','ERROR')",
)
@Check('CHK_nphies_payment_notices_amount', '"amount" >= 0')
@Entity('nphies_payment_notices')
export class NphiesPaymentNotice {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'reconciliation_id' })
  reconciliationId!: string;

  @Column({ type: 'uuid', name: 'outbound_message_id', nullable: true })
  outboundMessageId!: string | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'amount',
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({ type: 'char', length: 3, name: 'currency' })
  currency!: string;

  /** PENDING MISS-02. Link fields PENDING OQ-PLN-03. */
  @Column({
    type: 'varchar',
    length: 64,
    name: 'payment_status_code',
    nullable: true,
  })
  paymentStatusCode!: string | null;

  @Column({ type: 'varchar', length: 16, name: 'status', default: 'DRAFT' })
  status!: string;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_payment_notices_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesPaymentReconciliation, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn([
    {
      name: 'reconciliation_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_payment_notices_reconciliation',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_payment_notices_reconciliation',
    },
  ])
  reconciliation!: NphiesPaymentReconciliation;

  @ManyToOne(() => NphiesMessage, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'outbound_message_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_payment_notices_outbound_message',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_payment_notices_outbound_message',
    },
  ])
  outboundMessage?: NphiesMessage | null;
}
