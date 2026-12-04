import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

import type { ZatcaEnvironment } from '../../modules/zatca/wafeq/wafeq-zatca.types';

/** What a delivery led to. */
export type ZatcaWebhookOutcome = 'REFRESH' | 'IGNORED' | 'UNKNOWN_DOCUMENT';

/**
 * One signed delivery from the provider (spec 021). Only what is needed to recognise a repeat and
 * to explain what was done: never the body.
 */
@Entity('zatca_webhook_events')
@Unique('UQ_zatca_webhook_events_delivery', ['environment', 'event_id'])
@Index('IDX_zatca_webhook_events_received', ['received_at'])
export class ZatcaWebhookEvent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 12 })
  environment!: ZatcaEnvironment;

  @Column({ type: 'varchar', length: 200 })
  event_id!: string;

  @Column({ type: 'varchar', length: 80, nullable: true })
  event_type!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  wafeq_document_id!: string | null;

  @Column({ type: 'uuid', nullable: true })
  document_id!: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  outcome!: ZatcaWebhookOutcome | null;

  @CreateDateColumn({ type: 'timestamptz' })
  received_at!: Date;
}
