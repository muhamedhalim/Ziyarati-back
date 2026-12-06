import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
} from 'typeorm';

export const REVIEW_REPORT_REASONS = [
  'FAKE',
  'OFFENSIVE',
  'PRIVACY',
  'OTHER',
] as const;
export type ReviewReportReason = (typeof REVIEW_REPORT_REASONS)[number];

/**
 * Spec 022 (T060/T063, data-model.md §7) — a clinic staff member's report of a review on their
 * clinic. One per staff member and review (`UQ_review_reports_review_user`); a clinic cannot hide,
 * edit or delete a review, only report it to the platform's moderators.
 */
@Entity('review_reports')
export class ReviewReport {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  review_id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid' })
  reported_by!: string;

  @Column({ type: 'varchar', length: 32 })
  reason!: ReviewReportReason;

  @Column({ type: 'text', nullable: true })
  note?: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
