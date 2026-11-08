import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  Index,
  Check,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { Branch } from '../SaaS-Core/Branch';
import { Appointment } from './Appointment';
import { AppointmentSource } from '../enums';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

/** Legacy source: rows written by the 2026-11-05 "sale at consultation start" design (and its backfill). */
export const CONSULTATION_SALE_SOURCE_STARTED = 'CONSULTATION_STARTED';

/**
 * The live source (decision D1, 2026-11-08): a sale is recognised when the
 * visit is COMPLETED — the price is final and a completed visit is terminal,
 * so a recognised sale can never be followed by a cancellation.
 */
export const CONSULTATION_SALE_SOURCE_COMPLETED = 'CONSULTATION_COMPLETED';

/**
 * One row per COMPLETED visit — THE "Sales" ledger behind every Sales figure
 * (analytics + dashboard). The only writer is `AppointmentsService.changeStatus`
 * (→ COMPLETED), whatever the payment method: cash ("Mark as paid") and Tap
 * write `payments`, never a sale.
 *
 * SALES ≠ COLLECTION. A row is written when the visit is completed, never when
 * money moves. It records the value
 * of the service that has begun, taken from the server-side price snapshot
 * (`appointments.total_amount`); `payments` is neither read nor written.
 *
 * EXACTLY ONCE is a DATABASE guarantee: `UQ_consultation_sales_appointment`
 * turns a double click, a retry, or an owner and a receptionist starting the
 * same booking together into a no-op for the second writer.
 *
 * The row is a SNAPSHOT: branch, staff, channel, amount and currency are
 * copied at start time, so later edits to the appointment never re-date or
 * re-price history.
 */
@Entity('consultation_sales')
@Index('UQ_consultation_sales_appointment', ['tenant', 'appointment'], {
  unique: true,
})
@Index('IDX_consultation_sales_tenant_recognized', ['tenant', 'recognized_at'])
@Index('IDX_consultation_sales_branch_recognized', [
  'tenant',
  'branch',
  'recognized_at',
])
@Check('consultation_sales_amount_nonneg', '"amount" >= 0')
export class ConsultationSale {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false })
  tenant!: Tenant;

  @ManyToOne(() => Branch, { nullable: false })
  branch!: Branch;

  @ManyToOne(() => Appointment, { nullable: false })
  appointment!: Appointment;

  /** Provider on the appointment at start time. Plain uuid: history must survive staff removal. */
  @Column({ type: 'uuid', nullable: true })
  staff_id?: string | null;

  /** Set only when the booking holds exactly one service; a bundle has no single service. */
  @Column({ type: 'uuid', nullable: true })
  service_id?: string | null;

  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: number;

  /**
   * Undiscounted value of the visit (sum of the lines' original prices) —
   * `amount` minus this is the offer discount. NULL on rows written before
   * promotions existed. Groundwork for Net Sales; not summed anywhere yet.
   */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  original_amount?: number | null;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  /** Booking channel snapshot — what the Advanced tab's channel table groups by. */
  @Column({ type: 'varchar', length: 20 })
  source_channel!: AppointmentSource;

  /** The moment the sale was recognised (visit completed; legacy rows: started). The ONLY date sales are bucketed by. */
  @Column({ type: 'timestamptz' })
  recognized_at!: Date;

  /** The user who completed the visit. NULL for backfilled rows whose log carried no actor. */
  @Column({ type: 'uuid', nullable: true })
  recognized_by_user_id?: string | null;

  @Column({
    type: 'varchar',
    length: 32,
    default: CONSULTATION_SALE_SOURCE_STARTED,
  })
  source!: string;

  /** Rows created by `scripts/backfill-consultation-sales.ts`; lets a rollback remove exactly those. */
  @Column({ type: 'boolean', default: false })
  backfilled!: boolean;

  @CreateDateColumn()
  created_at!: Date;
}
