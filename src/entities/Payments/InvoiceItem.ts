import { Entity, PrimaryGeneratedColumn, Column, ManyToOne } from 'typeorm';

import { Invoice } from './Invoice';
import { Tenant } from '../SaaS-Core/Tenant';
import { Service } from '../Services/Service';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

@Entity('invoice_items')
export class InvoiceItem {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Invoice, {
    onDelete: 'CASCADE',
  })
  invoice!: Invoice;

  @ManyToOne(() => Tenant)
  tenant!: Tenant;

  @Column()
  description!: string;

  @Column({
    default: 1,
  })
  quantity!: number;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  unit_price!: number;

  /** The service this line sells (NULL on hand-made lines). */
  @ManyToOne(() => Service, { nullable: true, onDelete: 'SET NULL' })
  service?: Service | null;

  /** The undiscounted unit price when a promotion applied; NULL otherwise. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  original_unit_price?: number | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  total_price!: number;
}
