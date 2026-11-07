import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';

@Entity('notification_logs')
export class NotificationLog {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, {
    nullable: true,
  })
  tenant?: Tenant;

  @Column({ length: 100, nullable: true })
  template_id?: string;

  @Column({ length: 20, nullable: true })
  recipient_type?: string;

  @Column({ type: 'uuid', nullable: true })
  recipient_id?: string;

  @Column({ length: 20, nullable: true })
  channel?: string;

  @Column({ length: 20, nullable: true })
  status?: string;

  /** Provider message id for this attempt (correlates webhook delivery events). */
  @Column({ type: 'varchar', length: 255, nullable: true })
  provider_ref?: string;

  @Column({ type: 'text', nullable: true })
  error_message?: string;

  @Column({ type: 'timestamptz', nullable: true })
  sent_at?: Date;

  /**
   * When the QUEUED -> SENDING claim was taken (gap-closure pass — see
   * docs/CACHING_QUEUES_AUDIT.md §0.8.5). NULL for any row predating this
   * column, or one never claimed at all. Lets the claim tell "in-flight"
   * apart from "the claiming worker crashed and this is stuck" — see
   * `WhatsappExecutionService.claimQueuedLog`.
   */
  @Column({ type: 'timestamptz', nullable: true })
  claimed_at?: Date;

  /**
   * IDM-06/07 - set just before the Meta request of a claimed (queued) send. A
   * stale SENDING row carrying it is an UNKNOWN outcome, parked SEND_UNCERTAIN
   * instead of being re-sent.
   */
  @Column({ type: 'boolean', default: false })
  send_attempted!: boolean;

  /**
   * Caller-supplied business key (e.g. `workflow-action:{runId}:{actionIndex}`)
   * — partial-unique (see migration `WorkflowActionSourceRef1730016000000`) so
   * the DATABASE rejects a second row for the same business operation, giving
   * callers with no content-hash floor of their own (unlike email_logs) a real
   * idempotency guarantee. NULL for rows from callers with no business key.
   */
  @Column({ type: 'varchar', length: 255, nullable: true })
  source_ref?: string | null;

  /**
   * The scheduled notification this attempt was for (messaging audit MSG-11,
   * migration `NotificationLogAttemptHistory1730159000000`). NULL for ad-hoc
   * sends (manual, campaign, workflow) and rows written before the column. Every
   * attempt of one notification — retries, a WhatsApp try and its email
   * fallback — shares it, which makes them that notification's history.
   */
  @Column({ type: 'uuid', nullable: true })
  scheduled_notification_id?: string | null;

  /** The clinic's message template; `template_id` is the template actually sent. */
  @Column({ type: 'varchar', length: 100, nullable: true })
  notification_template_id?: string | null;

  /**
   * Provider delivery receipts for this attempt, forward-only
   * (ACCEPTED < DELIVERED < READ; FAILED), matched by `provider_ref`. `status`
   * stays the SEND outcome; each receipt keeps its own time, so a later READ
   * never erases when it was DELIVERED.
   */
  @Column({ type: 'varchar', length: 20, nullable: true })
  delivery_status?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  delivered_at?: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  read_at?: Date | null;

  /** Meta's reason for an asynchronous failure (scrubbed); `error_message` stays the send-time error. */
  @Column({ type: 'text', nullable: true })
  delivery_error?: string | null;

  @CreateDateColumn()
  created_at!: Date;
}
