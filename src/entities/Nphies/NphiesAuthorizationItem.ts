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
import { NphiesAuthorization } from './NphiesAuthorization';
import { NphiesCode } from './NphiesCode';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

/**
 * A line of an authorization snapshot (data-model D2).
 */
@Index(
  'UQ_nphies_authorization_items_sequence',
  ['authorizationId', 'sequence'],
  { unique: true },
)
@Index('UQ_nphies_authorization_items_id_tenant', ['id', 'tenantId'], {
  unique: true,
})
@Check(
  'CHK_nphies_authorization_items_net',
  'ABS("net" - (("quantity" * "unit_price") * "factor" + "tax")) <= 0.01',
)
@Entity('nphies_authorization_items')
export class NphiesAuthorizationItem {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'authorization_id' })
  authorizationId!: string;

  @Column({ type: 'int', name: 'sequence' })
  sequence!: number;

  @Column({ type: 'uuid', name: 'code_id' })
  codeId!: string;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 4,
    name: 'quantity',
    transformer: decimalTransformer,
  })
  quantity!: number;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'unit_price',
    transformer: decimalTransformer,
  })
  unitPrice!: number;

  @Column({
    type: 'decimal',
    precision: 10,
    scale: 4,
    name: 'factor',
    default: 1,
    transformer: decimalTransformer,
  })
  factor!: number;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'tax',
    default: 0,
    transformer: decimalTransformer,
  })
  tax!: number;

  /** net = (quantity x unit_price) x factor + tax (V2.7 section 3.5). The CHECK allows a rounding tolerance of 0.01. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'net',
    transformer: decimalTransformer,
  })
  net!: number;

  /** ISO-4217. */
  @Column({ type: 'char', length: 3, name: 'currency' })
  currency!: string;

  /** The service date goes in Claim.item.servicePeriod.start (V2.7 section 7.3.1). */
  @Column({ type: 'date', name: 'service_period_start', nullable: true })
  servicePeriodStart!: string | null;

  @Column({
    type: 'varchar',
    length: 255,
    name: 'patient_invoice_identifier',
    nullable: true,
  })
  patientInvoiceIdentifier!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_authorization_items_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesAuthorization, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn([
    {
      name: 'authorization_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_authorization_items_authorization',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_authorization_items_authorization',
    },
  ])
  authorization!: NphiesAuthorization;

  @ManyToOne(() => NphiesCode, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'code_id',
    foreignKeyConstraintName: 'FK_nphies_authorization_items_code',
  })
  code!: NphiesCode;
}
