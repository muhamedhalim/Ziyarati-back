import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
} from 'typeorm';

export const FAVORITE_TARGET_TYPES = ['CLINIC', 'DOCTOR'] as const;
export type FavoriteTargetType = (typeof FAVORITE_TARGET_TYPES)[number];

/**
 * A clinic or doctor the patient saved (spec 022, data-model.md §5). Patient-side data: it points
 * at the clinic (`tenantId`) and, for a doctor, the staff profile, and holds nothing else. A
 * favourite whose clinic or doctor is no longer offered publicly stays stored but is not listed.
 * One row per target (`UQ_patient_favorites_target`). Behaviour: `FavoritesService` (T053).
 */
@Entity('patient_favorites')
export class PatientFavorite {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  patient_id!: string;

  @Column({ type: 'varchar', length: 8 })
  target_type!: FavoriteTargetType;

  @Column({ type: 'uuid', name: 'tenantId' })
  tenantId!: string;

  @Column({ type: 'uuid', nullable: true })
  staff_profile_id?: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
