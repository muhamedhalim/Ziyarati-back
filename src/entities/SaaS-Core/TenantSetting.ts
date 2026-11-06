import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  OneToOne,
  JoinColumn,
  Check,
} from 'typeorm';
import { Tenant } from '../SaaS-Core/Tenant';
import { decimalTransformer } from '../../common/transformers/decimal.transformer';

@Entity('tenant_settings')
@Check(
  'CHK_tenant_settings_ai_schedule_mode',
  `"ai_schedule_mode" IN ('ALWAYS','WORKING_HOURS','OUTSIDE_WORKING_HOURS')`,
)
@Check(
  'CHK_tenant_settings_ai_assignment_mode',
  `"ai_assignment_mode" IN ('ALL','ASSIGNED_ONLY')`,
)
@Check(
  'CHK_tenant_settings_ai_human_takeover_minutes',
  `"ai_human_takeover_minutes" BETWEEN 0 AND 1440`,
)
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

  /** Defaults to SAR — what bookings and payments are charged in (migration 1730123000000). */
  @Column({ default: 'SAR' })
  currency!: string;

  @Column({ default: true })
  bot_enabled!: boolean;

  /**
<<<<<<< HEAD
=======
   * How long the WhatsApp AI stays silent on a conversation after a staff member
   * replies to it, in minutes (0–1440). `0` (the default) = no automatic
   * takeover, which is exactly today's behaviour. Applied as a timestamp on the
   * conversation (`ai_paused_until`), not a timer.
   */
  @Column({ type: 'int', default: 0 })
  ai_human_takeover_minutes!: number;

  /**
   * When the WhatsApp AI may answer relative to the clinic's working hours:
   * `ALWAYS` (default, today's behaviour), `WORKING_HOURS` (only while open) or
   * `OUTSIDE_WORKING_HOURS` (only while closed — e.g. staff by day, AI at night).
   * Read in exactly one place, `WhatsappAiPolicyService`.
   */
  @Column({ type: 'varchar', length: 24, default: 'ALWAYS' })
  ai_schedule_mode!: string;

  /**
   * `ALL` (default) = the AI answers every conversation the other rules allow;
   * `ASSIGNED_ONLY` = only conversations staff assigned to it
   * (`conversations.ai_mode = 'ENABLED'`).
   */
  @Column({ type: 'varchar', length: 16, default: 'ALL' })
  ai_assignment_mode!: string;

  /**
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
   * @deprecated Staff working-hours enforcement is now a FIXED system
   * requirement, not a per-clinic opt-in: `AvailabilityService` always treats
   * "nothing configured for this staff member that day" as "not bookable"
   * (every HARD exclusion — holiday, time off, blocked period, inactive
   * staff, double-booking — was already unconditional). This column is no
   * longer read anywhere and is removed from `UpdateTenantSettingsDto` and
   * the Booking & Operations UI; kept only so existing rows are not broken by
   * a column drop.
=======
   * Whether a staff member must have an explicitly configured working window
   * (a `StaffSchedule` intersected with the branch's `WorkingHour`, or a
   * `CalendarSlot`) before they can be booked at a given time.
   *
   * Defaults to `false`: a clinic that has never populated schedules would
   * otherwise become unable to book anyone at all the moment this shipped. With
   * it off, "no schedule configured that day" means "no working-hours
   * constraint" — every HARD exclusion (holiday, time off, blocked period,
   * inactive staff, double-booking) is still enforced. With it on, "nothing
   * configured" means "not bookable".
   *
   * Read in exactly one place — `AvailabilityService.enforceWorkingHours` — so
   * every booking source (reception, admin, WhatsApp bot, public AI assistant,
   * integration platform) obeys it identically.
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
   */
  @Column({ default: false })
  enforce_staff_working_hours!: boolean;

<<<<<<< HEAD
  @Column({ type: 'timestamptz', nullable: true })
  updated_at?: Date;
=======
  /**
   * Monthly goal for completed appointments, set by the clinic owner and
   * shown as a progress card on the dashboard. `null` = no target set (the
   * card renders a "set a target" prompt rather than a 0% bar). The target
   * period is always the current UTC calendar month — there is no history of
   * past targets, only the standing goal.
   */
  @Column({ type: 'int', nullable: true })
  appointment_target?: number | null;

  /**
   * Monthly revenue goal, in the clinic's own {@link currency}, set by the
   * owner. Same semantics as {@link appointment_target}: `null` = unset.
   */
  @Column({
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
  })
  revenue_target?: number | null;

  @Column({ type: 'timestamptz', nullable: true })
  updated_at?: Date;

  /**
   * Spec 014 (Clinic Platform Completion) — FR-C017/FR-R015/FR-M002.
   * Fail-closed defaults, matching {@link public_booking_enabled}'s
   * precedent: no clinic starts accepting patient self-service or sending
   * reminders without an explicit opt-in.
   */
  @Column({ default: false })
  self_cancellation_enabled!: boolean;

  @Column({ default: false })
  self_reschedule_enabled!: boolean;

  @Column({ default: false })
  reminders_enabled!: boolean;

  /**
   * Minutes before an appointment's start to send a reminder. Validated
   * against the fixed supported set `{1440, 180, 60}` at the DTO layer
   * (`UpdateTenantSettingsDto`) — this column accepts whatever it is given.
   */
  @Column({ type: 'int', array: true, default: '{}' })
  reminder_lead_minutes!: number[];
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
}
