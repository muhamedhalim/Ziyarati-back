import { Entity, PrimaryGeneratedColumn, Column, ManyToOne, Index } from 'typeorm';

import { Invoice } from './Invoice';
import { Tenant } from '../SaaS-Core/Tenant';
import { Service } from '../Services/Service';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

// GAP-44: Postgres does not index FK columns; the invoice list subquery and the cascade need this.
@Index('IDX_invoice_items_invoice', ['invoice'])
@Entity('invoice_items')
export class InvoiceItem {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Invoice, {
    onDelete: 'CASCADE',
  })
  invoice!: Invoice;

  @ManyToOne(() => Tenant, { nullable: false })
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

  // ── VAT (spec 021). NULL on an invoice without VAT figures. ──────────────

  @Column({ type: 'int', nullable: true })
  line_no?: number | null;

  /** S = standard rated, Z = zero rated. */
  @Column({ type: 'char', length: 1, nullable: true })
  tax_category?: string | null;

  /** Basis points: 1500 = 15 %. */
  @Column({ type: 'int', nullable: true })
  tax_rate_bp?: number | null;

  @Column({ type: 'varchar', length: 24, nullable: true })
  exemption_reason?: string | null;

  /** This line's share of the invoice total, VAT included. Differs from `total_price` when the lines missed the total. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  allocated_gross_amount?: number | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  net_amount?: number | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  tax_amount?: number | null;
}
