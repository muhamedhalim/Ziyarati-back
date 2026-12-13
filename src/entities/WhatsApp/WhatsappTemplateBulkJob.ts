import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { WhatsappAccount } from './WhatsappAccount';
import { WhatsappTemplateBulkJobItem } from './WhatsappTemplateBulkJobItem';

/**
 * One "submit these library templates to my WABA" run, processed in the
 * background by the outbound WhatsApp worker (audit R5 / M4).
 *
 * The CATALOG is only a content source: every item becomes the clinic's own
 * copy on THIS job's WABA and is reviewed by Meta there. Nothing here is an
 * approval; Meta's verdict lands on the template row (sync / webhook).
 *
 * Status:
 *   queued   — created, waiting for a worker;
 *   running  — a worker is processing items;
 *   waiting  — paused on purpose until `next_run_at` (hourly creation budget, or
 *              a transient Meta refusal backing off);
 *   completed — every item reached a final outcome;
 *   stopped  — Meta refused in a way that would make further calls fail
 *              (`stopped_reason`); the rest are `not_attempted` and the job can
 *              be resumed;
 *   cancelled — the clinic cancelled it; the rest are `not_attempted`.
 * At most one queued/running/waiting job per WABA (partial unique index).
 */
@Entity('whatsapp_template_bulk_jobs')
@Index('IDX_wa_tpl_bulk_jobs_tenant_created', ['tenant', 'created_at'])
@Index('UQ_wa_tpl_bulk_jobs_active_waba', ['waba_id'], {
  unique: true,
  where: `status IN ('queued', 'running', 'waiting')`,
})
export class WhatsappTemplateBulkJob {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'CASCADE' })
  tenant!: Tenant;

  @ManyToOne(() => WhatsappAccount, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'whatsapp_account_id' })
  whatsapp_account?: WhatsappAccount | null;

  /** The WABA every item is submitted to — pinned at creation. */
  @Column({ type: 'varchar', length: 100 })
  waba_id!: string;

  @Column({ type: 'varchar', length: 20, default: 'queued' })
  status!: string;

  /** Install values shared by every item (`phoneNumber`, `offerUrl`). */
  @Column({ type: 'jsonb', default: () => `'{}'` })
  options!: { phoneNumber?: string; offerUrl?: string };

  @Column({ type: 'int' })
  total!: number;

  @Column({ type: 'varchar', length: 40, nullable: true })
  stopped_reason?: string | null;

  /** Consecutive transient backoffs (rate limit / Meta unavailable). */
  @Column({ type: 'int', default: 0 })
  transient_retries!: number;

  @Column({ type: 'timestamptz', nullable: true })
  next_run_at?: Date | null;

  @Column({ type: 'uuid', nullable: true })
  actor_user_id?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  started_at?: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  finished_at?: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;

  @OneToMany(() => WhatsappTemplateBulkJobItem, (i) => i.job)
  items?: WhatsappTemplateBulkJobItem[];
}
