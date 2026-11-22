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
import { ConsultationSale } from '../Calendar&Appointments/ConsultationSale';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

/**
 * One service line of a recognised visit sale, with its allocated share of the
 * sale amount (spec 018, R5). Written by `recordSaleForCompletedVisit` in the
 * same transaction as the sale; Σ `amount` per sale = the sale amount exactly
 * (`allocateVisitLines`). IMMUTABLE: a trigger refuses UPDATE, and refuses
 * DELETE unless the sale itself is being removed (FK cascade).
 *
 * `appointmentServiceId` is a plain uuid, not a foreign key — history survives
 * the removal of a service line from a booking. NULL = the single "unattributed"
 * line of a historic sale with no line rows left.
 */
@Index(
  'UQ_consultation_sale_lines_service',
  ['tenantId', 'appointmentServiceId'],
  { unique: true, where: '"appointmentServiceId" IS NOT NULL' },
)
@Index('IDX_consultation_sale_lines_sale', ['tenantId', 'saleId'])
@Check(
  'CHK_consultation_sale_lines_amounts',
  '"original_amount" >= 0 AND "amount" >= 0',
)
@Entity('consultation_sale_lines')
export class ConsultationSaleLine {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_consultation_sale_lines_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'uuid', name: 'saleId' })
  saleId!: string;

  @ManyToOne(() => ConsultationSale, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'saleId',
    foreignKeyConstraintName: 'FK_consultation_sale_lines_sale',
  })
  sale!: ConsultationSale;

  @Column({ type: 'uuid', name: 'appointmentServiceId', nullable: true })
  appointmentServiceId!: string | null;

  @Column({ type: 'uuid', name: 'serviceId', nullable: true })
  serviceId!: string | null;

  /** `COALESCE(original_price, price)` of the service line. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'original_amount',
    transformer: decimalTransformer,
  })
  originalAmount!: number;

  /** The line's allocated share of the sale amount (largest-remainder). */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
