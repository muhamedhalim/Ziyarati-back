import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  DeleteDateColumn,
  Index,
  Unique,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { Appointment } from '../Calendar&Appointments/Appointment';
import { Customer } from '../CRM/Customer';
import { Branch } from '../SaaS-Core/Branch';
import { StaffProfile } from '../Staff/StaffProfile';
import { InvoicePaymentStatus, InvoiceSource, InvoiceStatus } from '../enums';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

/** Identity of the parties, frozen on a visit invoice when it is issued. */
export interface InvoiceSnapshot {
  clinicName: string | null;
  clinicPhone: string | null;
  branchName: string | null;
  branchPhone: string | null;
  patientName: string | null;
  doctorName: string | null;
}

@Entity('invoices')
@Unique(['tenant', 'invoice_number'])
// A visit has at most ONE live visit/online invoice (hand-made ones are exempt).
@Index('UQ_invoices_appointment_live', ['tenant', 'appointment'], {
  unique: true,
  where: `"appointmentId" IS NOT NULL AND "source" <> 'MANUAL' AND "status" <> 'VOID' AND "deleted_at" IS NULL`,
})
export class Invoice {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false })
  tenant!: Tenant;

  @ManyToOne(() => Appointment, {
    nullable: true,
  })
  appointment?: Appointment;

  @ManyToOne(() => Customer, {
    nullable: true,
  })
  customer?: Customer;

  @Column()
  invoice_number!: string;

  /**
   * FR-I005 (spec 014, T092/T093) — snapshotted from `tenant_settings.currency`
   * at CREATE time, never re-read from the live setting afterward. A later
   * currency change must not rewrite an already-issued invoice's currency.
   */
  @Column({ type: 'varchar', length: 3 })
  currency!: string;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
  })
  total_amount!: number;

  @Column({
    type: 'enum',
    enum: InvoiceStatus,
    default: InvoiceStatus.DRAFT,
  })
  status!: InvoiceStatus;

  @Column({
    type: 'timestamptz',
    nullable: true,
  })
  issued_at?: Date;

  @Column({
    type: 'timestamptz',
    nullable: true,
  })
  paid_at?: Date;

  // ── Visit invoices & partial payments (migration InvoiceCollections) ─────

  /** The branch the visit happened at. NULL for hand-made invoices. */
  @ManyToOne(() => Branch, { nullable: true, onDelete: 'SET NULL' })
  branch?: Branch | null;

  /** The practitioner of the visit. NULL for hand-made invoices. */
  @ManyToOne(() => StaffProfile, { nullable: true, onDelete: 'SET NULL' })
  staff?: StaffProfile | null;

  @Column({
    type: 'varchar',
    length: 24,
    default: InvoiceSource.MANUAL,
  })
  source!: InvoiceSource;

  /** Σ undiscounted line totals; `total_amount` = subtotal − discount. NULL on hand-made invoices. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  subtotal_amount?: number | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
  })
  discount_amount!: number;

  /**
   * Net money collected against this invoice. DERIVED from its `payments` rows
   * and written ONLY by `syncInvoiceBalance` — never incremented elsewhere.
   */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
  })
  paid_amount!: number;

  @Column({
    type: 'varchar',
    length: 24,
    default: InvoicePaymentStatus.UNPAID,
  })
  payment_status!: InvoicePaymentStatus;

  /**
   * What the patient still owes: the one stored receivable (spec 018, R4).
   * Written ONLY by `syncInvoiceBalance`, next to `paid_amount`. 0 until that
   * writer ships and the re-derivation script has run.
   */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
  })
  balance_due!: number;

  /** OD-3: an unpaid clinic invoice can be voided; the void date reverses a non-visit sale. */
  @Column({ type: 'timestamptz', nullable: true })
  voided_at?: Date | null;

  @Column({ type: 'text', nullable: true })
  void_reason?: string | null;

  @Column({ type: 'uuid', nullable: true })
  voided_by_user_id?: string | null;

  @Column({ type: 'uuid', nullable: true })
  issued_by_user_id?: string | null;

  /**
   * Who/where, frozen at issue time (clinic, branch, patient, doctor names and
   * phones) so the document never changes when those records are later edited.
   */
  @Column({ type: 'jsonb', nullable: true })
  snapshot?: InvoiceSnapshot | null;

  @CreateDateColumn()
  created_at!: Date;

  @DeleteDateColumn()
  deleted_at?: Date;

  // ── T095/T096 (spec 014, US12) — document render tracking ──────────────

  /** Current rendered PDF's private, tenant-prefixed storage key (FR-I012). Overwritten each render. */
  @Column({ type: 'varchar', nullable: true })
  document_key?: string | null;

  /** Bumped by whatever should trigger a (re-)render: `finalize()`, the regenerate route. */
  @Column({ type: 'int', default: 0 })
  document_version!: number;

  /** The version `document_key` was actually rendered for. Behind `document_version` = pending. */
  @Column({ type: 'int', nullable: true })
  document_rendered_version?: number | null;
}
