import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
} from 'typeorm';

export const CONSENT_TYPES = [
  'APPOINTMENT_REMINDERS',
  'SERVICE_RECALLS',
  'MARKETING',
] as const;
export type ConsentType = (typeof CONSENT_TYPES)[number];

export const CONSENT_EVENT_SOURCES = [
  'PORTAL',
  'BOOKING_FLOW',
  'LINK',
] as const;
export type ConsentEventSource = (typeof CONSENT_EVENT_SOURCES)[number];

/**
 * One consent given or withdrawn (spec 022, data-model.md §5) — append-only evidence of what the
 * patient chose, where, and under which wording. `tenantId` is set only for per-clinic marketing.
 * Never updated or deleted by the application.
 */
@Entity('patient_consent_events')
export class PatientConsentEvent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  patient_id!: string;

  @Column({ type: 'varchar', length: 24 })
  consent_type!: ConsentType;

  @Column({ type: 'uuid', name: 'tenantId', nullable: true })
  tenantId?: string | null;

  @Column({ type: 'boolean' })
  granted!: boolean;

  @Column({ type: 'varchar', length: 16 })
  source!: ConsentEventSource;

  @Column({ type: 'varchar', length: 16 })
  wording_version!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
