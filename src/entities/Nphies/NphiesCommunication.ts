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

import { Tenant } from '../SaaS-Core/Tenant';
import { NphiesPayer } from './NphiesPayer';
import { NphiesMessage } from './NphiesMessage';

/**
 * A Communication request or reply about a claim or an authorization (data-model D5).
 */
@Index('IDX_nphies_communications_about', ['tenantId', 'aboutType', 'aboutId'])
@Check(
  'CHK_nphies_communications_direction',
  "\"direction\" IN ('INBOUND_REQUEST','OUTBOUND')",
)
@Check(
  'CHK_nphies_communications_about',
  "\"about_type\" IN ('CLAIM','AUTHORIZATION')",
)
@Check(
  'CHK_nphies_communications_status',
  "\"status\" IN ('OPEN','RESPONDED','CLOSED')",
)
@Entity('nphies_communications')
export class NphiesCommunication {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'varchar', length: 16, name: 'direction' })
  direction!: string;

  @Column({ type: 'varchar', length: 16, name: 'about_type' })
  aboutType!: string;

  /** The claim or authorization id. Polymorphic, so no foreign key. */
  @Column({ type: 'uuid', name: 'about_id' })
  aboutId!: string;

  @Column({ type: 'uuid', name: 'payer_id' })
  payerId!: string;

  @Column({ type: 'uuid', name: 'inbound_message_id', nullable: true })
  inboundMessageId!: string | null;

  @Column({ type: 'uuid', name: 'outbound_message_id', nullable: true })
  outboundMessageId!: string | null;

  /** Non-PHI summary for lists. The content lives in evidence and attachments. */
  @Column({ type: 'text', name: 'payload_summary', nullable: true })
  payloadSummary!: string | null;

  @Column({ type: 'varchar', length: 12, name: 'status', default: 'OPEN' })
  status!: string;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_communications_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesPayer, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'payer_id',
    foreignKeyConstraintName: 'FK_nphies_communications_payer',
  })
  payer!: NphiesPayer;

  @ManyToOne(() => NphiesMessage, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'inbound_message_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_communications_inbound_message',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_communications_inbound_message',
    },
  ])
  inboundMessage?: NphiesMessage | null;

  @ManyToOne(() => NphiesMessage, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'outbound_message_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_communications_outbound_message',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_communications_outbound_message',
    },
  ])
  outboundMessage?: NphiesMessage | null;
}
