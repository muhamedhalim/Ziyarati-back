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

import { Tenant } from '../SaaS-Core/Tenant';
import { NphiesMessage } from './NphiesMessage';

/**
 * One ClaimResponse received for an authorization or a claim (data-model D4). A reissue is a new row.
 */
@Index('UQ_nphies_adjudications_id_tenant', ['id', 'tenantId'], {
  unique: true,
})
@Index('IDX_nphies_adjudications_subject', [
  'tenantId',
  'subjectType',
  'subjectId',
  'receivedAt',
])
@Index('IDX_nphies_adjudications_message', ['inboundMessageId'])
@Check(
  'CHK_nphies_adjudications_subject',
  "\"subject_type\" IN ('AUTHORIZATION','CLAIM')",
)
@Check(
  'CHK_nphies_adjudications_outcome',
  "\"processing_outcome\" IN ('queued','complete','partial','error')",
)
@Check(
  'CHK_nphies_adjudications_decision',
  "\"adjudication_decision\" IS NULL OR \"adjudication_decision\" IN ('APPROVED','PARTIALLY_APPROVED','REJECTED','UNRECOGNISED')",
)
@Check(
  'CHK_nphies_adjudications_decision_only_complete',
  '"processing_outcome" = \'complete\' OR ("adjudication_decision" IS NULL AND "adjudication_decision_code" IS NULL)',
)
@Entity('nphies_adjudications')
export class NphiesAdjudication {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'varchar', length: 16, name: 'subject_type' })
  subjectType!: string;

  /** The authorization or claim id. Polymorphic, so no foreign key; the service resolves it inside the tenant. */
  @Column({ type: 'uuid', name: 'subject_id' })
  subjectId!: string;

  @Column({ type: 'uuid', name: 'inbound_message_id' })
  inboundMessageId!: string;

  @Column({ type: 'timestamptz', name: 'received_at', default: () => 'now()' })
  receivedAt!: Date;

  /** ClaimResponse business identifier (V2.7 section 6.2.9). */
  @Column({
    type: 'varchar',
    length: 255,
    name: 'response_identifier',
    nullable: true,
  })
  responseIdentifier!: string | null;

  /** queued, complete, partial or error. The PROCESSING state, never the decision (R-27). */
  @Column({ type: 'varchar', length: 16, name: 'processing_outcome' })
  processingOutcome!: string;

  /** From extension-adjudication-outcome, read only when the outcome is complete (R-27). Null otherwise. */
  @Column({
    type: 'varchar',
    length: 24,
    name: 'adjudication_decision',
    nullable: true,
  })
  adjudicationDecision!: string | null;

  /** The raw code. Literals PENDING MISS-02; an unknown code is UNRECOGNISED. */
  @Column({
    type: 'varchar',
    length: 120,
    name: 'adjudication_decision_code',
    nullable: true,
  })
  adjudicationDecisionCode!: string | null;

  @Column({
    type: 'varchar',
    length: 120,
    name: 'pre_auth_ref',
    nullable: true,
  })
  preAuthRef!: string | null;

  @Column({ type: 'jsonb', name: 'pre_auth_period', nullable: true })
  preAuthPeriod!: Record<string, unknown> | Record<string, unknown>[] | null;

  @Column({
    type: 'varchar',
    length: 120,
    name: 'reissue_reason',
    nullable: true,
  })
  reissueReason!: string | null;

  @Column({ type: 'text', name: 'disposition', nullable: true })
  disposition!: string | null;

  /** Sanitized. */
  @Column({
    type: 'text',
    array: true,
    name: 'error_codes',
    default: () => "'{}'",
  })
  errorCodes!: string[];

  /** INCOMPLETE_RESPONSE: a complete outcome whose items miss benefit, tax or approved-quantity. It does not drive financial state. */
  @Column({ type: 'boolean', name: 'incomplete_response', default: false })
  incompleteResponse!: boolean;

  /** Derived from the items, for display only. */
  @Column({ type: 'jsonb', name: 'totals', nullable: true })
  totals!: Record<string, unknown> | Record<string, unknown>[] | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_adjudications_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesMessage, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'inbound_message_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_adjudications_inbound_message',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_adjudications_inbound_message',
    },
  ])
  inboundMessage!: NphiesMessage;
}
