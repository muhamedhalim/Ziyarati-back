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
  // Plan-trial (subscription) schedule.
  WELCOME: 'WELCOME',
  FOLLOW_UP: 'FOLLOW_UP',
  FINAL: 'FINAL',
  // Clinic-trial (automatic, `tenants.trial_*`) schedule — owner decision D4:
  // WELCOME at approval, then the fixed days 7 / 10 / 13, then ENDED.
  DAY_7: 'DAY_7',
  DAY_10: 'DAY_10',
  DAY_13: 'DAY_13',
  ENDED: 'ENDED',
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
 * The identity of a PLAN-trial message is `(subscription_id, stage, sequence)`
 * and the database enforces it (`UQ_trial_engagement_messages_identity`); the
 * identity of a message about a clinic's AUTOMATIC trial (`subscription_id` NULL)
 * is `(tenant_id, stage, sequence)` (`UQ_trial_engagement_messages_clinic_trial`,
 * a partial index — a clinic's window is written once, ever). Either way a
 * double-fired cron or two worker replicas can claim the same message at most
 * once, with no in-process lock involved. The channel-level guarantees sit downstream —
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
// A clinic-trial message (no subscription): its identity is the clinic + stage.
// A clinic's trial window is written once, ever (`TenantTrialService`).
@Index(
  'UQ_trial_engagement_messages_clinic_trial',
  ['tenant', 'stage', 'sequence'],
  { unique: true, where: '"subscription_id" IS NULL' },
)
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

  /** NULL for a message about the clinic's automatic trial (`tenants.trial_*`). */
  @ManyToOne(() => Subscription, { nullable: true, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'subscription_id',
    foreignKeyConstraintName: 'FK_trial_engagement_messages_subscription',
  })
  subscription?: Subscription | null;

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

  /**
   * PENDING, QUEUED (handed to the email queue), SKIPPED_NO_ADDRESS,
   * SKIPPED_INVALID, SKIPPED_SUPPRESSED, SKIPPED_OPTED_OUT, FAILED — and, once
   * the email job has actually run, the PROVIDER's answer copied from
   * `email_logs`: SENT (accepted), FAILED, BOUNCED or COMPLAINED (SES feedback).
   */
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

  /** When the email provider accepted the message (from `email_logs.sent_at`). */
  @Column({ type: 'timestamptz', nullable: true })
  sent_at?: Date | null;

  /** The provider's id for the accepted email (from `email_logs`). */
  @Column({ type: 'varchar', length: 255, nullable: true })
  provider_message_id?: string | null;

  /** Why a CANCELLED message was not sent (`TRIAL_CANCEL_REASON`); never silent. */
  @Column({ type: 'varchar', length: 32, nullable: true })
  cancel_reason?: string | null;
}

/** Closed set of reasons a message is CANCELLED instead of sent. */
export const TRIAL_CANCEL_REASON = {
  /** Due per the schedule, but too long ago to still be worth sending (worker was down / feature just enabled). */
  MISSED: 'MISSED',
  /** Messaging switched off, or the platform left paid mode. */
  ENGINE_INACTIVE: 'ENGINE_INACTIVE',
  /** The clinic bought a paid subscription — a trial reminder would be wrong. */
  PAID: 'PAID',
  /** The trial's end moved (e.g. extended) after the message was claimed. */
  WINDOW_CHANGED: 'WINDOW_CHANGED',
  /** The trial is already over, so a "before it ends" message no longer applies. */
  TRIAL_OVER: 'TRIAL_OVER',
  /** The clinic is rejected / suspended / deactivated / deleted. */
  INELIGIBLE: 'INELIGIBLE',
  /** Plan trial only: the subscription is no longer a live TRIAL. */
  NOT_TRIAL: 'NOT_TRIAL',
} as const;
export type TrialCancelReason =
  (typeof TRIAL_CANCEL_REASON)[keyof typeof TRIAL_CANCEL_REASON];
