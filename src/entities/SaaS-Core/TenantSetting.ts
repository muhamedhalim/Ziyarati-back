import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  OneToOne,
  JoinColumn,
} from 'typeorm';
import { Tenant } from '../SaaS-Core/Tenant';

@Entity('tenant_settings')
export class TenantSetting {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @OneToOne(() => Tenant, (t) => t.settings, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'tenant_id' })
  tenant!: Tenant;

  @Column({ default: 'AUTO' })
  booking_confirmation!: string;

  @Column({ default: true })
  payment_required!: boolean;

  /**
   * @deprecated Never enforced anywhere in booking/cancellation logic (dead
   * storage — confirmed by a full-codebase trace). Removed from
   * `UpdateTenantSettingsDto` and the Booking & Operations UI; kept only so
   * existing rows and the read-only platform-support projection
   * (`ClinicSupportProfileService`) are not broken by a column drop.
   */
  @Column({ default: 24 })
  cancellation_hours!: number;

  /**
   * @deprecated Superseded by `review_request_delay_minutes` below, which
   * supports multiple independent delays instead of one. Never read by any
   * scheduling code (confirmed by a full-codebase trace) — kept only for
   * existing rows.
   */
  @Column({ default: 360 })
  feedback_delay_minutes!: number;

  /**
   * Which delays (in minutes, after the consultation ENDS — i.e.
   * `Appointment.completed_at`, not `created_at`) to send a WhatsApp
   * post-visit feedback/review request at. Each selected value schedules its
   * own independent, idempotent `ScheduledNotification`
   * (`ReviewRequestListener`, sourceRef `review-request:{appointmentId}:{minutes}`).
   * Only 30/60/120 are accepted (`UpdateTenantSettingsDto`); `[]` (the
   * default) means no automatic review request is ever sent.
   */
  @Column({ type: 'int', array: true, default: () => "'{}'" })
  review_request_delay_minutes!: number[];

  /**
   * @deprecated Never read for template/language selection anywhere (dead
   * storage — confirmed by a full-codebase trace; the real per-customer
   * locale is `Customer.preferred_locale`). Removed from
   * `UpdateTenantSettingsDto` and the Booking & Operations UI; kept only so
   * existing rows and the read-only platform-support projection are not
   * broken by a column drop.
   */
  @Column({ default: 'ar' })
  default_language!: string;

  @Column({ default: 'USD' })
  currency!: string;

  @Column({ default: true })
  bot_enabled!: boolean;

  /**
   * Whether this clinic is discoverable and bookable by ANONYMOUS visitors
   * through the public AI assistant.
   *
   * Defaults to `false`: listing a clinic publicly and letting strangers create
   * real appointments in it is a business decision the clinic opts into, not a
   * side effect of the feature shipping. Enforced in one place —
   * `PublicBookingContextService.resolveTenantFromBranch` — plus the public
   * discovery queries, so an opted-out clinic is neither listed nor bookable.
   */
  @Column({ default: false })
  public_booking_enabled!: boolean;

  /**
   * @deprecated Staff working-hours enforcement is now a FIXED system
   * requirement, not a per-clinic opt-in: `AvailabilityService` always treats
   * "nothing configured for this staff member that day" as "not bookable"
   * (every HARD exclusion — holiday, time off, blocked period, inactive
   * staff, double-booking — was already unconditional). This column is no
   * longer read anywhere and is removed from `UpdateTenantSettingsDto` and
   * the Booking & Operations UI; kept only so existing rows are not broken by
   * a column drop.
   */
  @Column({ default: false })
  enforce_staff_working_hours!: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  updated_at?: Date;
}
