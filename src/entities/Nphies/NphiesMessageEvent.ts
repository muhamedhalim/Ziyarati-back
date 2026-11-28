import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { NphiesMessage } from './NphiesMessage';

/**
 * Append-only history of a message (data-model E3). A trigger refuses UPDATE and DELETE.
 */
@Index('IDX_nphies_message_events_message', ['messageId', 'eventAt'])
@Entity('nphies_message_events')
export class NphiesMessageEvent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', name: 'message_id' })
  messageId!: string;

  @Column({ type: 'varchar', length: 24, name: 'from_state', nullable: true })
  fromState!: string | null;

  @Column({ type: 'varchar', length: 24, name: 'to_state', nullable: true })
  toState!: string | null;

  /** A code. Refusals before connecting are events here, not states (NO_USABLE_CREDENTIAL, TRANSMISSION_DISABLED). */
  @Column({ type: 'varchar', length: 64, name: 'reason_code', nullable: true })
  reasonCode!: string | null;

  @Column({ type: 'timestamptz', name: 'event_at', default: () => 'now()' })
  eventAt!: Date;

  /** user:<id> or worker. */
  @Column({ type: 'varchar', length: 80, name: 'actor' })
  actor!: string;

  @Column({
    type: 'varchar',
    length: 80,
    name: 'correlation_id',
    nullable: true,
  })
  correlationId!: string | null;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({
    name: 'tenantId',
    foreignKeyConstraintName: 'FK_nphies_message_events_tenant',
  })
  tenant!: Tenant;

  @ManyToOne(() => NphiesMessage, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn([
    {
      name: 'message_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'FK_nphies_message_events_message',
    },
    {
      name: 'tenantId',
      referencedColumnName: 'tenantId',
      foreignKeyConstraintName: 'FK_nphies_message_events_message',
    },
  ])
  message!: NphiesMessage;
}
