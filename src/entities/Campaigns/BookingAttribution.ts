import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

export type BookingSurface = 'PATIENT' | 'PUBLIC';

/**
 * The campaign visit an appointment came from (spec 022, T075): one row per appointment, written
 * when the booking is confirmed. Whether the appointment was then completed is read from the
 * appointment when a report is built, so it can never disagree with it. No personal data.
 */
@Entity('booking_attributions')
@Unique('UQ_booking_attributions_appointment', ['appointment_id'])
@Index('IDX_booking_attributions_tenant', ['tenant_id', 'created_at'])
@Check(
  'CHK_booking_attributions_surface',
  `"booking_surface" IN ('PATIENT', 'PUBLIC')`,
)
export class BookingAttribution {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  appointment_id!: string;

  @Column({ type: 'uuid' })
  tenant_id!: string;

  @Column({ type: 'uuid', nullable: true })
  link_id!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  utm_source!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  utm_medium!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  utm_campaign!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  utm_content!: string | null;

  @Column({ type: 'varchar', length: 300 })
  landing_path!: string;

  @Column({ type: 'varchar', length: 16 })
  booking_surface!: BookingSurface;

  @Column({ type: 'timestamptz' })
  first_visit_at!: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
