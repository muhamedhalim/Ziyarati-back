import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  Check,
  Index,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { Payment } from './Payment';
import { Invoice } from './Invoice';
import { User } from '../Auth&RBAC/User';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

// GAP-44: refund lookups by payment and the cascade from `payments` scan this FK.
// IDX_refunds_payment retired (audit R-06, migration 1730192300000): served by
// idx_refund_payment_status (paymentId, status).
// Refunds by the period they completed in (migration RefundCompletedAtInvoiceBalance).
@Index('IDX_refunds_completed_at', ['tenant', 'completed_at'], {
  where: `"status" = 'SUCCEEDED'`,
})
@Index('IDX_refunds_invoice', ['invoice'], {
  where: `"invoiceId" IS NOT NULL`,
})
@Entity('refunds')
@Check('CHK_refunds_amount_positive', '"amount" > 0')
@Check(
  'CHK_refunds_invoice_effect',
  `"invoice_effect" IS NULL OR "invoice_effect" IN ('CREDIT', 'RETURN')`,
)
export class Refund {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false })
  tenant!: Tenant;

  @ManyToOne(() => Payment)
  payment!: Payment;

  /**
   * The invoice whose services this refund returns (migration InvoiceRefunds).
   * NULL for amount-only refunds, webhook-adopted refunds and history. The
   * services themselves are the `refund_items` rows.
   */
  @ManyToOne(() => Invoice, { nullable: true, onDelete: 'SET NULL' })
  invoice?: Invoice | null;

  /** Fingerprint of the invoice-refund request, so a reused key is detected. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  request_hash?: string | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  @Column({
    type: 'text',
    nullable: true,
  })
  reason?: string;

  @Column({
    default: 'PENDING',
  })
  status!: string;

  /**
   * Caller-supplied idempotency key. A UNIQUE (tenant_id, idempotency_key)
   * partial index (created by PaymentsSchemaBootstrap / migration) makes refund
   * creation safe to retry — a replay returns the existing refund instead of
   * issuing a second gateway refund.
   */
  @Column({ nullable: true })
  idempotency_key?: string;

  /**
   * Gateway-side refund identifier. For refunds we initiate, this is the
   * provider's refund id; for refunds reconciled from a webhook (e.g. a refund
   * issued in the gateway dashboard), it is `recon:<eventId>`. A partial UNIQUE
   * index (created by PaymentsSchemaBootstrap / migration) makes reconciliation
   * idempotent at the DB level.
   */
  @Column({ nullable: true })
  gateway_refund_id?: string;

  @ManyToOne(() => User, {
    nullable: true,
  })
  processed_by?: User;

  /**
   * When the refund became SUCCEEDED / FAILED (stamped by
   * `RefundCompletionService.complete`, the one completion point). Financial
   * reports date a refund by this instant — when the money went back — never by
   * `created_at`. NULL while PENDING, and on history until the backfill runs.
   */
  @Column({ type: 'timestamptz', nullable: true })
  completed_at?: Date | null;

  /**
   * Was the linked invoice fully paid when this refund completed? CREDIT = yes
   * (a sale was given back), RETURN = no (collected money returned, the
   * remainder is still owed: a collection reversal, OD-12). NULL = legacy or no
   * invoice, treated as CREDIT.
   */
  @Column({ type: 'varchar', length: 8, nullable: true })
  invoice_effect?: 'CREDIT' | 'RETURN' | null;

  /**
   * The treasury account a COUNTER refund paid from (spec 018, T061). NULL for online
   * refunds (they go against gateway clearing) and for history.
   */
  @Column({ type: 'uuid', name: 'treasury_account_id', nullable: true })
  treasury_account_id?: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}