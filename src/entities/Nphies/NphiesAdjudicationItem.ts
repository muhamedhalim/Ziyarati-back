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
import { NphiesAdjudication } from './NphiesAdjudication';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

/**
 * An adjudication amount or value for one item and category (data-model D4). approved-quantity uses value; the others use amount.
 */
@Index(
  'UQ_nphies_adjudication_items_category',
  ['adjudicationId', 'itemSequence', 'category'],
  { unique: true },
)
@Check(
  'CHK_nphies_adjudication_items_measure',
  '"amount" IS NOT NULL OR "value" IS NOT NULL',
)
@Entity('nphies_adjudication_items')
export class NphiesAdjudicationItem {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'adjudication_id' })
  adjudicationId!: string;

  @Column({ type: 'int', name: 'item_sequence' })
  itemSequence!: number;

  /** benefit, tax, approved-quantity, patientShare, copay, deductible, and others (PENDING MISS-02). */
  @Column({ type: 'varchar', length: 64, name: 'category' })
  category!: string;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'amount',
    nullable: true,
    transformer: decimalTransformer,
  })
  amount!: number | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 4,
    name: 'value',
    nullable: true,
    transformer: decimalTransformer,
  })
  value!: number | null;

  @Column({ type: 'char', length: 3, name: 'currency', nullable: true })
  currency!: string | null;

  @Column({
    type: 'text',
    array: true,
    name: 'reason_codes',
    default: () => "'{}'",
  })
  reasonCodes!: string[];

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_adjudication_items_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesAdjudication, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn([
    {
      name: 'adjudication_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_adjudication_items_adjudication',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_adjudication_items_adjudication',
    },
  ])
  adjudication!: NphiesAdjudication;
}
