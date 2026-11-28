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
import { NphiesProviderProfile } from './NphiesProviderProfile';
import { NphiesExchangeEvidence } from './NphiesExchangeEvidence';

/**
 * An inbound message that could not be matched, held for review (data-model E5).
 */
@Index('IDX_nphies_quarantine_open', ['tenantId', 'status'])
@Check(
  'CHK_nphies_quarantine_reason',
  "\"reason\" IN ('NO_MATCH','MULTI_MATCH','UNKNOWN_REFERENCE','PROFILE_INVALID')",
)
@Check(
  'CHK_nphies_quarantine_status',
  "\"status\" IN ('OPEN','RESOLVED','DISCARDED')",
)
@Entity('nphies_quarantine')
export class NphiesQuarantine {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'provider_profile_id' })
  providerProfileId!: string;

  @Column({ type: 'uuid', name: 'inbound_evidence_id' })
  inboundEvidenceId!: string;

  @Column({ type: 'varchar', length: 24, name: 'reason' })
  reason!: string;

  /** No PHI. */
  @Column({ type: 'text', name: 'sanitized_summary', nullable: true })
  sanitizedSummary!: string | null;

  @Column({ type: 'varchar', length: 12, name: 'status', default: 'OPEN' })
  status!: string;

  @Column({ type: 'uuid', name: 'resolved_by_user_id', nullable: true })
  resolvedByUserId!: string | null;

  @Column({ type: 'timestamptz', name: 'resolved_at', nullable: true })
  resolvedAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_quarantine_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesProviderProfile, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn([
    {
      name: 'provider_profile_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_quarantine_provider_profile',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_quarantine_provider_profile',
    },
  ])
  providerProfile!: NphiesProviderProfile;

  @ManyToOne(() => NphiesExchangeEvidence, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn([
    {
      name: 'inbound_evidence_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_quarantine_inbound_evidence',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_quarantine_inbound_evidence',
    },
  ])
  inboundEvidence!: NphiesExchangeEvidence;
}
