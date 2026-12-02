import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  CreateDateColumn,
  Index,
} from 'typeorm';

import { Tenant } from '../SaaS-Core/Tenant';
import { User } from '../Auth&RBAC/User';
import { Appointment } from './Appointment';
import { AppointmentStatus } from '../enums';

/** How the clinic owner resolved a pending (unprocessed, past-day) queue visit. */
export enum QueuePendingResolutionKind {
  /** Hidden from the pending list; the appointment itself is left untouched. */
  DISMISSED = 'DISMISSED',
  /** Cancelled through the existing appointment cancellation workflow. */
  CANCELLED = 'CANCELLED',
}

/**
 * The owner's decision about ONE pending queue visit — an appointment whose
 * branch-local day has ended without the consultation being started and
 * completed (see `queue-pending.ts` for the exact rule).
 *
 * Kept apart from the appointment on purpose: "Ignore and hide" must not
 * change the appointment's status, history or money, so it can only live in
 * its own row. At most ONE resolution exists per appointment
 * (`UQ_queue_pending_resolutions_appointment`): the unique index is what
 * decides a race between two owners (or a dismiss and a cancel) — never an
 * application pre-check. Rows are never deleted by the application.
 */
@Entity('queue_pending_resolutions')
@Index('UQ_queue_pending_resolutions_appointment', ['tenant', 'appointment'], {
  unique: true,
})
export class QueuePendingResolution {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @ManyToOne(() => Tenant, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'tenantId' })
  tenant!: Tenant;

  @ManyToOne(() => Appointment, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'appointmentId' })
  appointment!: Appointment;

  @Column({ type: 'varchar', length: 16 })
  resolution!: QueuePendingResolutionKind;

  /** The appointment's status when the owner resolved it (evidence, never re-applied). */
  @Column({ type: 'varchar', length: 30 })
  previous_status!: AppointmentStatus;

  /** The owner who resolved it; kept as NULL if that user is ever removed. */
  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'resolved_by_id' })
  resolved_by?: User | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  resolved_at!: Date;

  /** Optional owner note (dismissal) or the cancellation reason. */
  @Column({ type: 'varchar', length: 500, nullable: true })
  note?: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
