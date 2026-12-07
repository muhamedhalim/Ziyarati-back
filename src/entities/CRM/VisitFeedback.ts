import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

/**
 * The quick-reply buttons of the library's "Rate a specific visit" template
 * (`visit_feedback_request`), in both languages, plus OTHER for a clinic's own
 * template whose buttons say something else (the tapped text is kept).
 */
export const VISIT_FEEDBACK_ANSWERS = [
  'EXCELLENT',
  'GOOD',
  'NEEDS_IMPROVEMENT',
  'OTHER',
] as const;
export type VisitFeedbackAnswer = (typeof VISIT_FEEDBACK_ANSWERS)[number];

/**
 * WhatsApp journey audit, gap 8 — the button a patient tapped on a post-visit
 * review-request message. PRIVATE to the clinic: never published, never turned
 * into stars, and separate from `customer_reviews` so the visit's one verified
 * review stays free for the patient to write from the review link.
 *
 * One row per appointment; a later tap replaces the earlier answer.
 */
@Entity('visit_feedback')
@Unique('UQ_visit_feedback_appointment', ['tenant_id', 'appointment_id'])
@Index('IDX_visit_feedback_tenant', ['tenant_id', 'created_at'])
@Check(
  'CHK_visit_feedback_answer',
  `"answer" IN ('EXCELLENT', 'GOOD', 'NEEDS_IMPROVEMENT', 'OTHER')`,
)
export class VisitFeedback {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  tenant_id!: string;

  @Column({ type: 'uuid' })
  appointment_id!: string;

  @Column({ type: 'uuid', nullable: true })
  customer_id!: string | null;

  /** The review-request message that was answered. */
  @Column({ type: 'uuid', nullable: true })
  scheduled_notification_id!: string | null;

  @Column({ type: 'varchar', length: 20 })
  answer!: VisitFeedbackAnswer;

  /** The tapped button's text, as the patient saw it. */
  @Column({ type: 'varchar', length: 100 })
  answer_text!: string;

  /** The patient's reply message (wamid) — the latest one recorded. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  wa_message_id!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
