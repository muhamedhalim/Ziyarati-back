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

/**
 * One NPHIES message (an outbound Bundle, or an inbound one received or polled) in the ledger (data-model E1).
 */
@Index('UQ_nphies_messages_id_tenant', ['id', 'tenantId'], { unique: true })
@Index('UQ_nphies_messages_bundle', ['tenantId', 'environment', 'bundleId'], {
  unique: true,
})
@Index(
  'UQ_nphies_messages_header',
  ['tenantId', 'environment', 'messageHeaderId'],
  { unique: true },
)
@Index('IDX_nphies_messages_sweep', ['tenantId', 'state', 'nextAttemptAt'])
@Index(
  'IDX_nphies_messages_focal',
  ['tenantId', 'environment', 'focalIdentifierSystem', 'focalIdentifierValue'],
  { where: '"focal_identifier_value" IS NOT NULL' },
)
@Check(
  'CHK_nphies_messages_environment',
  "\"environment\" IN ('simulated','oba','production')",
)
@Check(
  'CHK_nphies_messages_direction',
  "\"direction\" IN ('OUTBOUND','INBOUND')",
)
@Check(
  'CHK_nphies_messages_state',
  "\"state\" IN ('READY','SENDING','DELIVERED','REJECTED','OUTCOME_UNKNOWN','STALLED')",
)
@Check(
  'CHK_nphies_messages_transport_outcome',
  "\"transport_outcome\" IS NULL OR \"transport_outcome\" IN ('NO_RESPONSE','REJECTED_BY_NPHIES','DELIVERED')",
)
@Check(
  'CHK_nphies_messages_response_code',
  "\"response_code\" IS NULL OR \"response_code\" IN ('ok','transient-error','fatal-error')",
)
@Check('CHK_nphies_messages_attempts', '"attempt_count" >= 0')
@Check(
  'CHK_nphies_messages_request_sha256',
  '"request_sha256" ~ \'^[0-9a-f]{64}$\'',
)
@Entity('nphies_messages')
export class NphiesMessage {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'provider_profile_id' })
  providerProfileId!: string;

  @Column({ type: 'varchar', length: 16, name: 'environment' })
  environment!: string;

  @Column({ type: 'varchar', length: 8, name: 'direction' })
  direction!: string;

  /** From the contract registry (V2.7 sections 6.2.7-6.2.8). */
  @Column({ type: 'varchar', length: 120, name: 'event_code' })
  eventCode!: string;

  /** Bundle.id, a GUID (V2.7 section 6.2.11). */
  @Column({ type: 'uuid', name: 'bundle_id' })
  bundleId!: string;

  /** MessageHeader.id, a GUID (V2.7 section 6.2.12). */
  @Column({ type: 'uuid', name: 'message_header_id' })
  messageHeaderId!: string;

  /** Claim.identifier etc.; feeds duplicate detection (V2.7 section 6.7). */
  @Column({
    type: 'varchar',
    length: 255,
    name: 'focal_identifier_system',
    nullable: true,
  })
  focalIdentifierSystem!: string | null;

  @Column({
    type: 'varchar',
    length: 255,
    name: 'focal_identifier_value',
    nullable: true,
  })
  focalIdentifierValue!: string | null;

  /** Via MessageHeader.response.identifier (V2.7 section 6.2.13). */
  @Column({ type: 'uuid', name: 'response_to_message_id', nullable: true })
  responseToMessageId!: string | null;

  /** SHA-256 of the exact request bytes. */
  @Column({ type: 'char', length: 64, name: 'request_sha256' })
  requestSha256!: string;

  @Column({ type: 'varchar', length: 24, name: 'state', default: 'READY' })
  state!: string;

  @Column({
    type: 'varchar',
    length: 24,
    name: 'transport_outcome',
    nullable: true,
  })
  transportOutcome!: string | null;

  /** ok, transient-error or fatal-error (V2.7 section 6.2.13). */
  @Column({
    type: 'varchar',
    length: 24,
    name: 'response_code',
    nullable: true,
  })
  responseCode!: string | null;

  @Column({ type: 'int', name: 'attempt_count', default: 0 })
  attemptCount!: number;

  @Column({ type: 'timestamptz', name: 'next_attempt_at', nullable: true })
  nextAttemptAt!: Date | null;

  @Column({ type: 'timestamptz', name: 'last_attempt_at', nullable: true })
  lastAttemptAt!: Date | null;

  @Column({
    type: 'varchar',
    length: 80,
    name: 'correlation_id',
    nullable: true,
  })
  correlationId!: string | null;

  @Column({ type: 'uuid', name: 'created_by_user_id', nullable: true })
  createdByUserId!: string | null;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt!: Date;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_messages_tenant',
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
      foreignKeyConstraintName: 'FK_nphies_messages_provider_profile',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_messages_provider_profile',
    },
  ])
  providerProfile!: NphiesProviderProfile;

  @ManyToOne(() => NphiesMessage, { nullable: true, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'response_to_message_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_messages_response_to_message',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_messages_response_to_message',
    },
  ])
  responseToMessage?: NphiesMessage | null;
}
