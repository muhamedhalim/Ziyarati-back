import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  CreateDateColumn,
  Index,
  DeleteDateColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { WhatsappAccount } from './WhatsappAccount';

/**
 * A WhatsApp message template.
 *
 * Templates are OWNED BY META, not by us: they live on a WABA, Meta approves or
 * rejects them, and a business-initiated message can only use an approved one.
 * Rows here are therefore a synced mirror (see WhatsappTemplateSyncService),
 * with `provider_template_id` as the Meta-side identity and `waba_id` recording
 * which WABA the template belongs to — a campaign may only send a template
 * through an account on that same WABA, so this must be stored, not inferred.
 */
/*
 * Identity is per WABA, not per tenant (1730193200000-WhatsappTemplatePerWabaIdentity):
 *  - UNIQUE (tenantId, COALESCE(waba_id, ''), name, language), soft-deleted rows included;
 *  - UNIQUE (tenantId, COALESCE(waba_id, ''), library_key) over live library copies.
 * Meta scopes a template (and its approval) to one WABA, so the same library entry
 * on two WABAs of one clinic is two rows. Both keys are EXPRESSION indexes that
 * TypeORM metadata cannot declare: the migration owns them (drift baseline), and
 * synchronize is disabled.
 */
@Entity('whatsapp_templates')
@Index('IDX_whatsapp_template_waba', ['waba_id'])
export class WhatsappTemplate {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant)
  tenant!: Tenant;

  @ManyToOne(() => WhatsappAccount, {
    nullable: true,
  })
  whatsapp_account?: WhatsappAccount;

  @Column({ length: 100 })
  name!: string;

  @Column({ length: 10 })
  language!: string;

  @Column({ length: 50, nullable: true })
  category?: string;

  @Column({ default: 'draft' })
  status!: string;

  /**
   * Which catalog entry (`template-library.catalog.ts`) this row was adopted
   * from; NULL for hand-authored and synced templates. With `library_version`
   * it lets a newer catalog revision be OFFERED without overwriting the clinic's
   * edits.
   */
  @Column({ type: 'varchar', length: 64, nullable: true })
  library_key?: string | null;

  @Column({ type: 'int', nullable: true })
  library_version?: number | null;

  @Column({ type: 'jsonb', nullable: true })
  components?: Record<string, any>;

  /**
   * Meta's own template id. The stable identity across renames and the upsert
   * key for sync. NULL for locally-authored drafts never pushed to Meta.
   */
  @Column({ type: 'varchar', length: 100, nullable: true })
  provider_template_id?: string;

  /**
   * WABA this template belongs to (for a draft: the WABA it will be submitted
   * to, from its account; NULL while it has no account). Part of the row's
   * identity — see the class comment. Copied from the synced account rather than
   * joined at read time: a campaign's WABA-match check runs per recipient on
   * the send hot path, and the template can outlive the account row it came
   * from (reconnects create a new account for the same WABA).
   */
  @Column({ type: 'varchar', length: 100, nullable: true })
  waba_id?: string;

  /** Meta's rejection reason, when status is rejected. Diagnostic only. */
  @Column({ type: 'text', nullable: true })
  rejected_reason?: string;

  /**
   * Which trusted piece of data fills each placeholder when this template is
   * sent by the notification pipeline: `{ "1": "patient_name", "2": "appointment_date" }`.
   * Keys are the template's own placeholder names; values come from the closed
   * `WHATSAPP_TEMPLATE_VARIABLE_SOURCES` set and are resolved server-side from
   * the appointment / clinic / customer rows at send time.
   *
   * NULL means "no automation binding" — such a template can still be sent
   * manually (the sender types the values) but cannot be wired to a
   * notification rule while it declares placeholders.
   */
  @Column({ type: 'jsonb', nullable: true })
  variable_mapping?: Record<string, string> | null;

  /** Last time this row was reconciled with Meta. */
  @Column({ type: 'timestamptz', nullable: true })
  last_synced_at?: Date;

  /**
   * Per-kind ordering clocks of Meta's word on this row. A webhook of one kind
   * (review status, category, component texts) is applied only when it is not
   * older than the last write of the SAME kind, so a late event is never
   * dropped because a newer event of another kind arrived first. A full read
   * from Meta (pull, refresh, submit) stamps all three. `last_synced_at` stays
   * "last time anything from Meta was written" and is not an ordering guard.
   */
  @Column({ type: 'timestamptz', nullable: true })
  status_event_at?: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  category_event_at?: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  components_event_at?: Date | null;

  /**
   * Meta's OWN last status/event word for this copy (APPROVED, PAUSED,
   * LIMIT_EXCEEDED, LOCKED, IN_APPEAL, FLAGGED…), kept verbatim next to the
   * mapped `status`: several Meta states collapse into one local status, and
   * the clinic needs the real one to know what to do. Diagnostic only — never
   * read by the send gate, which uses `status`.
   */
  @Column({ type: 'varchar', length: 30, nullable: true })
  meta_status?: string | null;

  /**
   * Meta's explanation that came with that status, when it sent one: the
   * pause/lock `other_info` (e.g. "FIRST_PAUSE: …") or a disable date.
   */
  @Column({ type: 'varchar', length: 500, nullable: true })
  meta_status_detail?: string | null;

  /** Meta's quality rating of this copy on its WABA: GREEN, YELLOW, RED or UNKNOWN. */
  @Column({ type: 'varchar', length: 20, nullable: true })
  quality_score?: string | null;

  /** When Meta last rated it — orders quality webhooks independently of status. */
  @Column({ type: 'timestamptz', nullable: true })
  quality_score_at?: Date | null;

  /** The category before Meta's last recategorisation, if any. */
  @Column({ type: 'varchar', length: 50, nullable: true })
  previous_category?: string | null;

  /**
   * A recategorisation Meta has ANNOUNCED but not applied yet (impending
   * `template_category_update`, or `correct_category` on a read): the template
   * will become this category at `pending_category_at`. Cleared when applied.
   */
  @Column({ type: 'varchar', length: 50, nullable: true })
  pending_category?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  pending_category_at?: Date | null;

  @CreateDateColumn()
  created_at!: Date;

  @DeleteDateColumn()
  deleted_at?: Date;
}
