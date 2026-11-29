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
import { NphiesClaim } from './NphiesClaim';
import { NphiesCode } from './NphiesCode';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';
import { Invoice } from '../Payments/Invoice';

/**
 * A line of a claim snapshot (data-model D3). The patient invoice identifier is mandatory per item (V2.7 section 7.4.2.2).
 */
@Index('UQ_nphies_claim_items_sequence', ['claimId', 'sequence'], {
  unique: true,
})
@Check(
  'CHK_nphies_claim_items_net',
  'ABS("net" - (("quantity" * "unit_price") * "factor" + "tax")) <= 0.01',
)
@Index('IDX_nphies_claim_items_service', ['tenantId', 'appointmentServiceId'], {
  where: '"appointment_service_id" IS NOT NULL',
})
@Check('CHK_nphies_claim_items_share', '"patient_share_collected" >= 0')
@Entity('nphies_claim_items')
export class NphiesClaimItem {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'claim_id' })
  claimId!: string;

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

  @Column({
    type: 'varchar',
    length: 120,
    name: 'internal_code',
    nullable: true,
  })
  internalCode!: string | null;

  /** The appointment service this line covers (no foreign key, by design; migration NphiesClaimServiceLink). */
  @Column({ type: 'uuid', name: 'appointment_service_id', nullable: true })
  appointmentServiceId!: string | null;

  /** extension-patientInvoice. URL casing per OQ-PLN-02. */
  @Column({ type: 'varchar', length: 255, name: 'patient_invoice_identifier' })
  patientInvoiceIdentifier!: string;

  @Column({ type: 'uuid', name: 'invoice_id', nullable: true })
  invoiceId!: string | null;

  /** extension-patientShare: the amount COLLECTED from the patient (V2.7 section 3.5), read from payments at build time. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    name: 'patient_share_collected',
    default: 0,
    transformer: decimalTransformer,
  })
  patientShareCollected!: number;

  @Column({ type: 'date', name: 'service_date' })
  serviceDate!: string;

  @Column({ type: 'int', name: 'days_supply', nullable: true })
  daysSupply!: number | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_claim_items_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesClaim, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'claim_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_claim_items_claim',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_claim_items_claim',
    },
  ])
  claim!: NphiesClaim;

  @ManyToOne(() => NphiesCode, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'code_id',
    foreignKeyConstraintName: 'FK_nphies_claim_items_code',
  })
  code!: NphiesCode;

  @ManyToOne(() => Invoice, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'invoice_id',
    foreignKeyConstraintName: 'FK_nphies_claim_items_invoice',
  })
  invoice?: Invoice | null;
}
