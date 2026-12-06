import { Column, CreateDateColumn, DeleteDateColumn, Entity, JoinColumn, ManyToOne, OneToOne, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";
import { Customer } from "./Customer";
import { Tenant } from "../SaaS-Core/Tenant";
import { Appointment } from "../Calendar&Appointments/Appointment";

/**
 * Spec 022 (T060, data-model.md §7) — who sees a review:
 * - `PUBLISHED`: public on ZiyaraBooking (behind `PUBLIC_REVIEWS_ENABLED`);
 * - `PENDING_CHECK`: an automated content check flagged it; a platform admin publishes or hides it;
 * - `HIDDEN`: hidden by a platform admin (and every review written before verified reviews existed);
 * - `REMOVED_BY_PATIENT`: withdrawn by its author; kept for audit, still the appointment's one review.
 * The clinic sees every status in its own review list.
 */
export const REVIEW_STATUSES = [
  'PUBLISHED',
  'PENDING_CHECK',
  'HIDDEN',
  'REMOVED_BY_PATIENT',
] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

@Entity('customer_reviews')
export class CustomerReview {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant)
  tenant!: Tenant;

  @ManyToOne(() => Customer)
  customer!: Customer;

  @OneToOne(() => Appointment, {
    nullable: false,
  })
  @JoinColumn({ name: 'appointment_id' })
  appointment!: Appointment;

  @Column({
    type: 'smallint',
  })
  rating!: number;

  /** The doctor's own rating, 1–5, when the visit had a doctor and the patient gave one. */
  @Column({ type: 'smallint', nullable: true })
  doctor_rating?: number | null;

  /** The visit's doctor and branch (copied from the appointment when the review is written). */
  @Column({ type: 'uuid', name: 'staffId', nullable: true })
  staffId?: string | null;

  @Column({ type: 'uuid', name: 'branchId', nullable: true })
  branchId?: string | null;

  /** The ZiyaraBooking account that wrote it; null for reviews from elsewhere or a deleted account. */
  @Column({ type: 'uuid', nullable: true })
  patient_id?: string | null;

  @Column({ type: 'varchar', length: 20, default: 'PUBLISHED' })
  status!: ReviewStatus;

  @Column({ type: 'timestamptz', nullable: true })
  published_at?: Date | null;

  /** The platform admin who last hid, restored or published it, and why. */
  @Column({ type: 'uuid', nullable: true })
  moderated_by?: string | null;

  @Column({ type: 'text', nullable: true })
  moderation_reason?: string | null;

  @Column({ type: 'integer', default: 0 })
  report_count!: number;

  /** What the automated content check found (`PENDING_CHECK` when not empty). */
  @Column({ type: 'jsonb', nullable: true })
  check_flags?: string[] | null;

  @Column({
    type: 'text',
    nullable: true,
  })
  comment?: string;

  @Column({
    type: 'text',
    nullable: true,
  })
  reply?: string;

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;

  @DeleteDateColumn()
  deleted_at?: Date;
}
