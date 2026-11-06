import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { User } from '../Auth&RBAC/User';
import { Subscription } from './Subscription';
import { Tenant } from './Tenant';
import { TrialEngagementMessage } from './TrialEngagementMessage';

/**
 * A clinic owner's satisfaction answer for their free trial — a 1–5 rating and
 * an optional comment, nothing more (this is not a survey system).
 *
 * ONE ANSWER PER TRIAL: `UQ_trial_feedback_subscription` makes the owner's
 * submission an upsert, so a second click updates the answer instead of
 * piling up duplicates. `tenant_id` and `subscription_id` are always resolved
 * server-side from the signed-in owner's session, never read from a request.
 *
 * `submitted_by_user_id` and `source_message_id` use SET NULL so removing the
 * user or the message that prompted the answer never deletes the feedback.
 */
@Entity('trial_feedback')
@Index('UQ_trial_feedback_subscription', ['subscription'], { unique: true })
// Platform admin list: newest answers first.
@Index('IX_trial_feedback_created', ['created_at'])
@Check('CHK_trial_feedback_rating', `"rating" BETWEEN 1 AND 5`)
export class TrialFeedback {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'tenant_id',
    foreignKeyConstraintName: 'FK_trial_feedback_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => Subscription, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'subscription_id',
    foreignKeyConstraintName: 'FK_trial_feedback_subscription',
  })
  subscription!: Subscription;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'submitted_by_user_id',
    foreignKeyConstraintName: 'FK_trial_feedback_user',
  })
  submitted_by?: User | null;

  @Column({ type: 'smallint' })
  rating!: number;

  @Column({ type: 'varchar', length: 1000, nullable: true })
  comment?: string | null;

  /** The message the owner answered from, when they arrived through one. */
  @ManyToOne(() => TrialEngagementMessage, {
    nullable: true,
    onDelete: 'SET NULL',
  })
  @JoinColumn({
    name: 'source_message_id',
    foreignKeyConstraintName: 'FK_trial_feedback_source_message',
  })
  source_message?: TrialEngagementMessage | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
