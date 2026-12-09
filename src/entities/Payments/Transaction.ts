import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { Payment } from './Payment';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

// GAP-44: payment detail lookups and the cascade from `payments` scan this FK.
// IDX_transactions_payment retired (audit R-05, migration 1730192300000): the
// bootstrap/migration-owned idx_txn_payment (paymentId, created_at) serves it.
@Entity('transactions')
export class Transaction {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false })
  tenant!: Tenant;

  @ManyToOne(() => Payment)
  payment!: Payment;

  @Column({
    nullable: true,
  })
  gateway_transaction_id?: string;

  @Column()
  type!: string;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column()
  status!: string;

  @Column({
    type: 'jsonb',
    nullable: true,
  })
  raw_response?: Record<string, any>;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}