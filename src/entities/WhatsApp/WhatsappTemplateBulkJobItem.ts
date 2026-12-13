import {
  Column,
  Entity,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { WhatsappTemplateBulkJob } from './WhatsappTemplateBulkJob';

/**
 * One catalog entry inside a {@link WhatsappTemplateBulkJob}. Written as soon
 * as its outcome is known, so a crash, a redeploy or a browser that went away
 * never loses what already happened.
 *
 * Outcome:
 *   pending           — not processed yet;
 *   submitting        — the Meta create call is in flight (a redelivered job
 *                       re-runs it: Meta refuses a duplicate name + language,
 *                       so a template is never created twice);
 *   adopted / existing — the draft was created / already there (no submit);
 *   already_submitted — this WABA's copy was already with Meta;
 *   submitted         — Meta RECEIVED it (`template_status` is Meta's answer,
 *                       normally pending — never "approved" from here);
 *   failed            — refused (`error`), not retried automatically;
 *   not_attempted     — the job stopped or was cancelled first.
 */
@Entity('whatsapp_template_bulk_job_items')
@Index('UQ_wa_tpl_bulk_job_items_job_key', ['job', 'library_key'], {
  unique: true,
})
@Index('IDX_wa_tpl_bulk_job_items_waba_called', ['waba_id', 'meta_called_at'])
export class WhatsappTemplateBulkJobItem {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => WhatsappTemplateBulkJob, (j) => j.items, {
    nullable: false,
    onDelete: 'CASCADE',
  })
  job!: WhatsappTemplateBulkJob;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'CASCADE' })
  tenant!: Tenant;

  /** Copied from the job: the hourly creation budget is counted per WABA. */
  @Column({ type: 'varchar', length: 100 })
  waba_id!: string;

  @Column({ type: 'int' })
  position!: number;

  @Column({ type: 'varchar', length: 120 })
  library_key!: string;

  @Column({ type: 'uuid', nullable: true })
  template_id?: string | null;

  @Column({ type: 'varchar', length: 20, default: 'pending' })
  outcome!: string;

  /** The template row's local status after this item (Meta's verdict, never self-set). */
  @Column({ type: 'varchar', length: 30, nullable: true })
  template_status?: string | null;

  @Column({ type: 'jsonb', nullable: true })
  error?: { code: string; message: string; reason?: string } | null;

  /** When a Meta create call was made for this item — the pacing ledger. */
  @Column({ type: 'timestamptz', nullable: true })
  meta_called_at?: Date | null;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
