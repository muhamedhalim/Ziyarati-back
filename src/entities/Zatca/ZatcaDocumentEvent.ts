import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

import type { ZatcaDocumentStatus } from './ZatcaDocument';

/** One change of a ZATCA document (spec 021). Append-only (a trigger enforces it). No personal data. */
@Entity('zatca_document_events')
@Index('IDX_zatca_document_events_document', ['document_id', 'created_at'])
export class ZatcaDocumentEvent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  tenantId!: string;

  @Column({ type: 'uuid' })
  document_id!: string;

  @Column({ type: 'varchar', length: 20, nullable: true })
  from_status!: ZatcaDocumentStatus | null;

  @Column({ type: 'varchar', length: 20 })
  to_status!: ZatcaDocumentStatus;

  @Column({ type: 'varchar', length: 8 })
  actor!: 'user' | 'system';

  @Column({ type: 'uuid', nullable: true })
  actor_user_id!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  reason!: string | null;

  @Column({ type: 'int', nullable: true })
  http_status!: number | null;

  @Column({ type: 'int', default: 0 })
  attempt_no!: number;

  @Column({ type: 'char', length: 64, nullable: true })
  request_sha256!: string | null;

  @Column({ type: 'timestamptz', default: () => 'clock_timestamp()' })
  created_at!: Date;
}
