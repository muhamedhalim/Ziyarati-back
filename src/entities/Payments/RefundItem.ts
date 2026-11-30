import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { Refund } from './Refund';
import { InvoiceItem } from './InvoiceItem';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

/**
 * What a refund returned money FOR: one invoice line and the part of the refund's
 * amount that belongs to it (migration InvoiceRefunds).
 *
 * The invoice line itself is never changed. A line is "refunded" by the rows
 * here whose refund is PENDING or SUCCEEDED, so a FAILED refund releases it.
 */
@Entity('refund_items')
@Unique('UQ_refund_items_refund_item', ['refund', 'invoiceItem'])
@Index('IDX_refund_items_invoice_item', ['invoiceItem'])
@Index('IDX_refund_items_tenant', ['tenant'])
@Check('CHK_refund_items_amount_positive', '"amount" > 0')
export class RefundItem {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false })
  tenant!: Tenant;

  @ManyToOne(() => Refund, { nullable: false, onDelete: 'CASCADE' })
  refund!: Refund;

  /** No cascade: a refunded line cannot be deleted from under its refund. */
  @ManyToOne(() => InvoiceItem, { nullable: false })
  invoiceItem!: InvoiceItem;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
