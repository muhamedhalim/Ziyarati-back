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
import { NphiesProviderProfile } from './NphiesProviderProfile';

/**
 * One polling run (data-model E4).
 */
@Index('IDX_nphies_poll_runs_profile', [
  'tenantId',
  'providerProfileId',
  'startedAt',
])
@Check(
  'CHK_nphies_poll_runs_trigger',
  "\"trigger_kind\" IN ('SCHEDULED','MANUAL','TAG_QUEUED_MESSAGES')",
)
@Check('CHK_nphies_poll_runs_received', '"messages_received" >= 0')
@Entity('nphies_poll_runs')
export class NphiesPollRun {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'provider_profile_id' })
  providerProfileId!: string;

  @Column({ type: 'varchar', length: 24, name: 'trigger_kind' })
  triggerKind!: string;

  /** Include types, period and count (at most 100). Values are PENDING OQ-PLN-01. */
  @Column({ type: 'jsonb', name: 'filters', default: () => "'{}'" })
  filters!: Record<string, unknown> | Record<string, unknown>[];

  @Column({ type: 'timestamptz', name: 'started_at', default: () => 'now()' })
  startedAt!: Date;

  @Column({ type: 'timestamptz', name: 'finished_at', nullable: true })
  finishedAt!: Date | null;

  @Column({ type: 'int', name: 'messages_received', default: 0 })
  messagesReceived!: number;

  @Column({ type: 'varchar', length: 24, name: 'result', nullable: true })
  result!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_poll_runs_tenant',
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
      foreignKeyConstraintName: 'FK_nphies_poll_runs_provider_profile',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_poll_runs_provider_profile',
    },
  ])
  providerProfile!: NphiesProviderProfile;
}
