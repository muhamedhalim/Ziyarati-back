import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  OneToOne,
  OneToMany,
  JoinColumn,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  Index,
  Unique,
  Check,
} from 'typeorm';

import { encryptedFieldTransformer } from '../../common/crypto/field-cipher.registry';
import { User } from '../Auth&RBAC/User';
import { Tenant } from '../SaaS-Core/Tenant';
import { StaffService } from './StaffService';
import { StaffSchedule } from './StaffSchedule';
import { StaffTimeOff } from './StaffTimeOff';
import { StaffCommission } from './StaffCommission';
import { StaffRating } from './StaffRating';
import { StaffServiceCategory } from './StaffServiceCategory';
import {
  ProfessionalTitle,
  STAFF_PROFESSIONAL_TITLE_ENUM_NAME,
} from './professional-title.enum';
import type { IdentityDocumentType } from '../../common/validators/identity-document';

@Entity('staff_profiles')
@Index(['tenant'])
@Unique('UQ_staff_profiles_public_slug', ['public_slug'])
// Target of the composite (staffId, tenantId) FK on `staff_service_categories`.
@Unique('UQ_staff_profiles_id_tenant', ['id', 'tenant'])
@Check(
  'CHK_staff_profiles_provider_title',
  `NOT "is_medical_provider" OR "professional_title" IS NOT NULL`,
)
export class StaffProfile {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @OneToOne(() => User)
  @JoinColumn({ name: 'user_id' })
  user!: User;

  @ManyToOne(() => Tenant)
  tenant!: Tenant;

  /**
   * Marketplace BE-2 (T060) — stable, GLOBALLY unique public identifier for
   * the flat `/doctors/[doctorSlug]` route (the route has no clinic segment,
   * so per-tenant uniqueness would not be enough — two clinics' "Dr. Ahmed
   * Ali" are a real collision). Name-derived at creation with deterministic
   * numeric disambiguation (`StaffService`), backfilled for existing rows by
   * migration. Assigned once; a later name change does NOT repoint it.
   */
  @Column({ type: 'varchar', length: 160 })
  public_slug!: string;

  /**
   * Professional identity, separate from the account role: only a row with this
   * flag is a medical provider (a doctor, or an owner who opted in). Never infer
   * it from `user_roles`.
   */
  @Column({ type: 'boolean', default: false })
  is_medical_provider!: boolean;

  /** Required while {@link is_medical_provider} is true. */
  @Column({
    type: 'enum',
    enum: ProfessionalTitle,
    enumName: STAFF_PROFESSIONAL_TITLE_ENUM_NAME,
    nullable: true,
  })
  professional_title?: ProfessionalTitle | null;

  @Column({
    type: 'text',
    nullable: true,
  })
  bio?: string;

  /**
   * Legacy/external avatar URL for rows created before private storage, OR a
   * short-lived signed URL resolved in-memory from `avatar_storage_key` for
   * API responses (see `StaffService.withResolvedAvatar`) — never both
   * meaningfully at once. The S3 upload flow never accepts an arbitrary
   * external URL going forward; the app only ever clears this column
   * (`StaffService.update` nulls it whenever `avatarStorageKey` changes), it
   * never writes a new URL into it.
   */
  @Column({ type: 'text', nullable: true })
  avatar_url?: string | null;

  /**
   * Private S3 object key (`<tenantId>/staff-avatar/<uuid>.<ext>`). Never a
   * URL. Typed as `| null` (not just optional) because TypeORM's `save()`
   * skips `undefined` properties on UPDATE — clearing this column requires
   * assigning `null` explicitly, not `undefined`.
   */
  @Column({ type: 'varchar', nullable: true })
  avatar_storage_key?: string | null;

  /** Optional HR employee number. Free text, clinic-internal. */
  @Column({ type: 'varchar', length: 50, nullable: true })
  employee_number?: string | null;

  /**
   * Optional national ID. Sensitive PII — never exposed on public routes.
   * F-20 / R2-3: encrypted at rest through the same envelope as `customers.national_id` once
   * FIELD_ENCRYPTION_MODE=on (legacy plaintext still reads). `text` because an envelope is longer
   * than 50 characters. No blind index: nothing looks staff up by this value (not unique, not
   * searchable), so exact-match support would add a correlation surface for no use.
   */
  @Column({
    type: 'text',
    nullable: true,
    transformer: encryptedFieldTransformer,
  })
  national_id?: string | null;

  /**
   * Type of `national_id`: NATIONAL_ID | IQAMA | PASSPORT. NULL = legacy,
   * unclassified value (kept as stored). See common/validators/identity-document.ts.
   */
  @Column({ type: 'varchar', length: 20, nullable: true })
  national_id_type?: IdentityDocumentType | null;

  /**
   * DEPRECATED — no longer read or written. Appointment spacing is the service
   * duration. The column is kept (no migration) so existing rows, seeds and
   * rollbacks keep working.
   */
  @Column({
    default: 0,
  })
  booking_buffer_minutes!: number;

  @Column({
    default: true,
  })
  is_available_for_booking!: boolean;

  @OneToMany(() => StaffService, (staffService) => staffService.staff)
  staffServices!: StaffService[];

  /** Classifications this medical provider treats. */
  @OneToMany(() => StaffServiceCategory, (link) => link.staff)
  serviceCategories!: StaffServiceCategory[];

  @OneToMany(() => StaffSchedule, (schedule) => schedule.staff)
  schedules!: StaffSchedule[];

  @OneToMany(() => StaffTimeOff, (timeOff) => timeOff.staff)
  timeOffs!: StaffTimeOff[];

  @OneToMany(() => StaffCommission, (commission) => commission.staff)
  commissions!: StaffCommission[];

  @OneToMany(() => StaffRating, (rating) => rating.staff)
  ratings!: StaffRating[];

  @CreateDateColumn()
  created_at!: Date;

  /** Drives outbound-sync change detection (see IntegrationUpsertService.listDirtyInternal). */
  @UpdateDateColumn()
  updated_at!: Date;

  @DeleteDateColumn()
  deleted_at?: Date;
}
