import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { NphiesPaymentReconciliation } from './NphiesPaymentReconciliation';
import { NphiesClaim } from './NphiesClaim';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

/**
 * An amount of a payment advice allocated to a claim of the same tenant (data-model D6). An allocation that does not resolve to this tenant's claim is quarantined instead of stored here.
 */
@Index('IDX_nphies_reconciliation_allocations_claim', ['tenantId', 'claimId'])
// IDX_nphies_reconciliation_allocations_reconciliation retired (audit R-09h,
// migration 1730192500000): UQ_nphies_reconciliation_allocations_line leads with it.
@Check('CHK_nphies_reconciliation_allocations_amount', '"amount" >= 0')
@Entity('nphies_reconciliation_allocations')
export class NphiesReconciliationAllocation {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'reconciliation_id' })
  reconciliationId!: string;

  @Column({ type: 'uuid', name: 'claim_id' })
  claimId!: string;

  @Column({ type: 'int', name: 'claim_item_sequence', nullable: true })
  claimItemSequence!: number | null;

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

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_reconciliation_allocations_tenant',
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
      foreignKeyConstraintName:
        'FK_nphies_reconciliation_allocations_reconciliation',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName:
        'FK_nphies_reconciliation_allocations_reconciliation',
    },
  ])
  reconciliation!: NphiesPaymentReconciliation;

  @ManyToOne(() => NphiesClaim, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'claim_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_reconciliation_allocations_claim',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_reconciliation_allocations_claim',
    },
  ])
  claim!: NphiesClaim;
}
