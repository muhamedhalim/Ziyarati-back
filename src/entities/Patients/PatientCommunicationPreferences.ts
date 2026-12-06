import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

export const PATIENT_CHANNELS = ['whatsapp', 'email'] as const;
export type PatientChannel = (typeof PATIENT_CHANNELS)[number];

/**
 * The patient's own communication choices (spec 022, data-model.md §5). One row per patient,
 * written the first time they change something; until then the defaults apply (reminders on,
 * service recalls off, WhatsApp). Read by the notification dispatcher for every clinic record
 * linked to the patient (`PatientPreferenceGate`). Behaviour: `PreferencesService` (T054).
 */
@Entity('patient_communication_preferences')
export class PatientCommunicationPreferences {
  @PrimaryColumn({ type: 'uuid' })
  patient_id!: string;

  @Column({ type: 'boolean', default: true })
  appointment_reminders!: boolean;

  @Column({ type: 'boolean', default: false })
  service_recalls!: boolean;

  @Column({ type: 'jsonb', default: () => `'["whatsapp"]'::jsonb` })
  channels!: PatientChannel[];

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
