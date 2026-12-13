import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  Index,
  Check,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { Branch } from '../SaaS-Core/Branch';
import { Appointment } from '../Calendar&Appointments/Appointment';
import { Customer } from '../CRM/Customer';
import { Invoice } from './Invoice';
import { PaymentStatus, SettlementStatus } from '../enums';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';
import {
  CAPTURED_PAYMENT_STATUSES_SQL,
  COLLECTED_PAYMENT_STATUSES_SQL,
} from '../../modules/payments/payment-status-sql';

@Entity('payments')
// Money invariants (migration FinancialIntegrityChecks).
@Check('CHK_payments_amount_positive', '"amount" > 0')
@Check(
  'CHK_payments_refunded_within_amount',
  '"refunded_amount" >= 0 AND "refunded_amount" <= "amount"',
)
// Counter checkout details (migration CounterPaymentTender).
@Check(
  'CHK_payments_card_type',
  `"card_type" IS NULL OR "card_type" IN ('mada', 'gcc', 'visa', 'mastercard')`,
)
@Check(
  'CHK_payments_cash_tender',
  '("amount_received" IS NULL AND "change_due" IS NULL) OR ("amount_received" IS NOT NULL AND "change_due" IS NOT NULL AND "change_due" >= 0 AND "amount_received" = "amount" + "change_due")',
)
// (tenant, status) prefix index retired (audit R-03, migration 1730192300000):
// idx_payments_settlement_claim (tenant, status, …) serves every such lookup.
@Index(['paid_at'])
@Index(['appointment'])
// Customer-delete FK check (tenant offboarding), audit M-11, migration 1730192700000.
@Index('IDX_payments_customer_fk', ['customer'], {
  where: '"customerId" IS NOT NULL',
})
// Explicit name: the migration creates the same index, so a dev `synchronize`
// boot recognises it instead of adding a differently-named duplicate.
@Index('idx_payments_tenant_purpose_status', ['tenant', 'purpose', 'status'])
// A visit may be paid in several counter instalments (partial payments), so
// there is deliberately NO one-counter-payment-per-visit index any more: the
// guarantees are the invoice row lock, the balance check and the per-tenant
// unique `idempotency_key` (migration InvoiceCollections dropped the old index).
@Index('UQ_payments_tenant_idempotency_key', ['tenant', 'idempotency_key'], {
  unique: true,
  where: '"idempotency_key" IS NOT NULL',
})
@Index('IDX_payments_invoice', ['invoice'], {
  where: `"invoiceId" IS NOT NULL`,
})
// The rows of one split submission (migration SplitPaymentGroup).
@Index('IDX_payments_split_group', ['tenant', 'split_group_id'], {
  where: `"split_group_id" IS NOT NULL`,
})
// Sales reports: collected visit payments by the instant they were taken.
@Index('IDX_payments_sales_paid_at', ['tenant', 'paid_at'], {
  where: `"appointmentId" IS NOT NULL AND "status" IN (${COLLECTED_PAYMENT_STATUSES_SQL})`,
})
// Clinic money events (gross collections): includes fully REFUNDED payments,
// which the index above excludes (migration RefundCompletedAtInvoiceBalance).
@Index('IDX_payments_clinic_money_events', ['tenant', 'paid_at'], {
  where: `"status" IN (${CAPTURED_PAYMENT_STATUSES_SQL}) AND "purpose" IN ('BOOKING', 'MANUAL') AND "deleted_at" IS NULL`,
})
export class Payment {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false })
  tenant!: Tenant;

  @ManyToOne(() => Branch, {
    nullable: true,
  })
  branch?: Branch;

  @ManyToOne(() => Appointment, {
    nullable: true,
  })
  appointment?: Appointment;

  @ManyToOne(() => Customer, {
    nullable: true,
  })
  customer?: Customer;

  /** The patient invoice this payment settles (visit/online/instalment payments). */
  @ManyToOne(() => Invoice, { nullable: true, onDelete: 'SET NULL' })
  invoice?: Invoice | null;

  /**
   * Shared by the payments one split submission created (e.g. cash + card),
   * NULL for every other payment. Each row is still a payment of its own.
   */
  @Column({ type: 'uuid', nullable: true })
  split_group_id?: string | null;

  /** The staff user who took a counter payment; NULL for gateway payments. */
  @Column({ type: 'uuid', nullable: true })
  collected_by_user_id?: string | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({
    default: 'USD',
  })
  currency!: string;

  @Column({
    type: 'enum',
    enum: PaymentStatus,
    default: PaymentStatus.PENDING,
  })
  status!: PaymentStatus;

  @Column({
    nullable: true,
  })
  gateway?: string;

  @Column({
    nullable: true,
    unique: true,
  })
  gateway_payment_id?: string;

  /**
   * Unique PER TENANT (`UQ_payments_tenant_idempotency_key`, class-level
   * index above), as `CreatePaymentDto` documents. It was globally unique until
   * migration PaymentsTenantScopedIdempotency1730191900000 (indexing audit T-07).
   */
  @Column({
    nullable: true,
  })
  idempotency_key?: string;

  @Column({
    type: 'enum',
    enum: SettlementStatus,
    default: SettlementStatus.UNSETTLED,
  })
  settlement_status!: SettlementStatus;

  // ── Persisted financial breakdown (frozen at the moment of payment) ───────
  // Gross is `amount`. Fees may change over time, so we store the figures used
  // at capture rather than recomputing later. Populated when the gateway/config
  // provide them; default 0 keeps `net = gross` until fee data is available.

  /** Gateway processing fee in major units (as reported by the gateway adapter). */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
  })
  gateway_fee!: number;

  /** Platform/marketplace commission retained by the platform. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
  })
  platform_fee!: number;

  /** Amount owed to the clinic: gross − gateway_fee − platform_fee. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  net_amount?: number;

  /** Payment instrument as reported by the gateway (e.g. `creditcard`, `applepay`). */
  @Column({ nullable: true })
  payment_method?: string;

  /**
   * Card scheme the cashier selected for an in-clinic card payment (mada / gcc /
   * visa / mastercard). Descriptive only, never proof of payment. NULL for cash,
   * for online payments (their scheme is the gateway's `payment_method`) and for
   * payments recorded before the column existed.
   */
  @Column({ type: 'varchar', length: 16, nullable: true })
  card_type?: string | null;

  /** Cash handed over by the customer; `amount` is what was applied to the invoice. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  amount_received?: number | null;

  /** Cash returned to the customer: `amount_received - amount`. */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  change_due?: number | null;

  /**
   * What this payment is FOR — see `PAYMENT_PURPOSE`. Decides whose money it is:
   * BOOKING/MANUAL are the clinic's, ADDON/BILLING_UPGRADE are the platform's.
   * Defaults to BOOKING so a row written by any path that predates the column
   * keeps its historical meaning.
   */
  @Column({ type: 'varchar', length: 24, default: 'BOOKING' })
  purpose!: string;

  /**
   * Who moves the money to the clinic — see `SETTLEMENT_MODE`. The settlement
   * run claims only INTERNAL rows; a provider-settled (Tap) or platform-revenue
   * payment must never be batched into a clinic payout.
   */
  @Column({ type: 'varchar', length: 16, default: 'INTERNAL' })
  settlement_mode!: string;

  /**
   * When `gateway_fee` / `net_amount` became FINAL. NULL = provisional: a Tap
   * charge reports no fee at capture, so the figures are filled in later by
   * reconciliation (Phase 5). Gateways that report the fee at capture stamp it
   * immediately.
   */
  @Column({ type: 'timestamptz', nullable: true })
  fees_reconciled_at?: Date | null;

  /** The gateway payout (Tap `payout_…`) that paid this charge out to the merchant, once known. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  provider_payout_id?: string | null;

  /** Gateway merchant identifiers (marketplace split context), when provided. */
  @Column({ nullable: true })
  merchant_id?: string;

  @Column({ nullable: true })
  sub_merchant_id?: string;

  /** Cumulative successfully-refunded amount (mirrors the Refund ledger). */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
  })
  refunded_amount!: number;

  /** NONE | PARTIAL | FULL — denormalised refund state for fast filtering. */
  @Column({ nullable: true })
  refund_status?: string;

  @Column({ type: 'timestamptz', nullable: true })
  refunded_at?: Date;

  /** Gateway failure reason captured on a failed payment. */
  @Column({ type: 'text', nullable: true })
  failure_reason?: string;

  /** Free-form gateway metadata snapshot (never trusted for money math). */
  @Column({ type: 'jsonb', nullable: true })
  metadata?: Record<string, any>;

  @Column({
    type: 'timestamptz',
    nullable: true,
  })
  paid_at?: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at?: Date;

  @DeleteDateColumn()
  deleted_at?: Date;
}
