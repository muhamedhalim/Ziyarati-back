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

import { Subscription } from './Subscription';
import { Tenant } from './Tenant';

/** Which message of a trial's schedule a ledger row is. */
export const TRIAL_MESSAGE_STAGE = {
  WELCOME: 'WELCOME',
  FOLLOW_UP: 'FOLLOW_UP',
  FINAL: 'FINAL',
} as const;
export type TrialMessageStage =
  (typeof TRIAL_MESSAGE_STAGE)[keyof typeof TRIAL_MESSAGE_STAGE];

/**
 * Lifecycle of the message as a whole. `SENT` means both channels were
 * attempted and handed on (email accepted by the provider, in-app row
 * written) — never that the email reached an inbox; per-channel detail lives
 * in `in_app_status` / `email_status` and the provider outcome in `email_logs`.
 */
export const TRIAL_MESSAGE_STATUS = {
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  SENT: 'SENT',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
} as const;
export type TrialMessageStatus =
  (typeof TRIAL_MESSAGE_STATUS)[keyof typeof TRIAL_MESSAGE_STATUS];

const sqlList = (o: Record<string, string>): string =>
  Object.values(o)
    .map((v) => `'${v}'`)
    .join(',');

/**
 * Ledger of the free-trial messages a clinic owner is due — ONE ROW PER
 * LOGICAL MESSAGE, written by the trial-engagement sweep in the same
 * transaction as the outbox row that delivers it.
 *
 * The identity of a message is `(subscription_id, stage, sequence)` and the
 * database enforces it (`UQ_trial_engagement_messages_identity`): a double-fired
 * cron or two worker replicas can claim the same message at most once, with no
 * in-process lock involved. The channel-level guarantees sit downstream —
 * `email_logs.idempotency_key` and `in_app_notifications (recipient_user_id,
 * dedupe_key)` — so a redelivered job cannot send a second email or notification.
 *
 * `sequence` is 0 for WELCOME and FINAL (one each per trial) and 1..n for
 * FOLLOW_UP. `trial_ends_at` snapshots `subscriptions.ends_at` when the row is
 * claimed so a later change to the trial's end is visible as staleness.
 *
 * Statuses are varchar + CHECK (not a Postgres enum) like the rest of the
 * billing ledgers, so adding a value never needs `ALTER TYPE`. `in_app_status`
 * and `email_status` are free-form varchars on purpose: they are diagnostic
 * outcomes written by the deliverer, not an invariant the database guards.
 */
@Entity('trial_engagement_messages')
@Index(
  'UQ_trial_engagement_messages_identity',
  ['subscription', 'stage', 'sequence'],
  { unique: true },
)
// Admin "Trials" view: newest messages per clinic.
@Index('IX_trial_engagement_messages_tenant_created', ['tenant', 'created_at'])
@Check(
  'CHK_trial_engagement_messages_stage',
  `"stage" IN (${sqlList(TRIAL_MESSAGE_STAGE)})`,
)
@Check(
  'CHK_trial_engagement_messages_status',
  `"status" IN (${sqlList(TRIAL_MESSAGE_STATUS)})`,
)
@Check('CHK_trial_engagement_messages_sequence', `"sequence" >= 0`)
export class TrialEngagementMessage {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** Deleting the clinic takes its message history with it. */
  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'tenant_id',
    foreignKeyConstraintName: 'FK_trial_engagement_messages_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => Subscription, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'subscription_id',
    foreignKeyConstraintName: 'FK_trial_engagement_messages_subscription',
  })
  subscription!: Subscription;

  @Column({ type: 'varchar', length: 16 })
  stage!: TrialMessageStage;

  @Column({ type: 'smallint' })
  sequence!: number;

  /** When the schedule says this message became due (not when it was sent). */
  @Column({ type: 'timestamptz' })
  due_at!: Date;

  /** `subscriptions.ends_at` at claim time. */
  @Column({ type: 'timestamptz' })
  trial_ends_at!: Date;

  @Column({
    type: 'varchar',
    length: 16,
    default: TRIAL_MESSAGE_STATUS.PENDING,
  })
  status!: TrialMessageStatus;

  /** PENDING, CREATED, DUPLICATE, NO_RECIPIENT, MUTED or FAILED. */
  @Column({ type: 'varchar', length: 16, default: 'PENDING' })
  in_app_status!: string;

  /** PENDING, QUEUED, SKIPPED_NO_ADDRESS, SKIPPED_INVALID, SKIPPED_SUPPRESSED, SKIPPED_OPTED_OUT or FAILED. */
  @Column({ type: 'varchar', length: 24, default: 'PENDING' })
  email_status!: string;

  @Column({ type: 'smallint', default: 0 })
  attempts!: number;

  /** Truncated failure reason. Never holds an address or a token. */
  @Column({ type: 'varchar', length: 500, nullable: true })
  last_error?: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  processed_at?: Date | null;
}
