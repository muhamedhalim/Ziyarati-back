import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';

/**
 * One Meta template-CREATE call, whichever path made it (a single submit, a
 * create-and-submit, a library bulk run). The ONE ledger Meta's per-WABA
 * hourly creation cap is counted against (`WhatsappTemplateCreateBudgetService`),
 * so a bulk run and clicks on "Submit" can never add up past the cap.
 *
 * Written BEFORE the call (a call that crashes still counts). Rows older than
 * the counting window are pruned as new ones are written.
 */
@Entity('whatsapp_template_create_calls')
@Index('IDX_wa_tpl_create_calls_waba_called', ['waba_id', 'called_at'])
export class WhatsappTemplateCreateCall {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'CASCADE' })
  tenant!: Tenant;

  @Column({ type: 'varchar', length: 100 })
  waba_id!: string;

  /** `single` (submit / create) or `bulk` (library bulk run). Audit only. */
  @Column({ type: 'varchar', length: 20 })
  source!: string;

  @Column({ type: 'uuid', nullable: true })
  template_id?: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  called_at!: Date;
}
