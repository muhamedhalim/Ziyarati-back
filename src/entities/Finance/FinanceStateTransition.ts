import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';

export const FINANCE_ENTITY_TYPES = [
  'cash_closing',
  'treasury_adjustment',
  'compensation_payout',
  'financial_period',
  'expense',
  'compensation_agreement',
  'invoice',
  'finance_settings',
  'treasury_account',
] as const;
export type FinanceEntityType = (typeof FINANCE_ENTITY_TYPES)[number];

/**
 * The authoritative, in-transaction audit trail of financial state changes
 * (FR-086, spec 018). APPEND-ONLY — a database trigger rejects UPDATE and
 * DELETE (`trg_finance_append_only`). `metadata` holds identifiers and amounts
 * only, never payee bank details or patient data (NFR-004).
 */
@Index('IDX_finance_transitions_entity', [
  'tenantId',
  'entityType',
  'entityId',
  'createdAt',
])
@Index('IDX_finance_transitions_self_approval', ['tenantId', 'selfApproval'], {
  where: '"self_approval"',
})
@Entity('finance_state_transitions')
export class FinanceStateTransition {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_finance_state_transitions_tenant',
  })
  tenant!: Tenant;

  @Column({ type: 'varchar', length: 32, name: 'entity_type' })
  entityType!: FinanceEntityType;

  @Column({ type: 'uuid', name: 'entity_id' })
  entityId!: string;

  @Column({ type: 'varchar', length: 24, name: 'from_status', nullable: true })
  fromStatus!: string | null;

  @Column({ type: 'varchar', length: 24, name: 'to_status', nullable: true })
  toStatus!: string | null;

  /** NULL = the system. Deliberately not a foreign key (see the migration). */
  @Column({ type: 'uuid', name: 'actor_user_id', nullable: true })
  actorUserId!: string | null;

  /** OD-16 / FR-066: the approver or executor is also the submitter, proposer or requester. */
  @Column({ type: 'boolean', name: 'self_approval', default: false })
  selfApproval!: boolean;

  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  metadata!: Record<string, unknown> | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
