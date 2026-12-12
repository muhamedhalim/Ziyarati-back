import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { CURRENCY_CODE_PATTERN } from '../../../common/utils/currency-code.util';
import { BULK_IDS_MAX } from '../../../common/validators/limits';
import { ApiPropertyOptional } from '@nestjs/swagger';

import {
  AI_ASSIGNMENT_MODE,
  AI_SCHEDULE_MODE,
} from '../../whatsapp/whatsapp-ai-policy.constants';

const AI_SCHEDULE_MODE_VALUES = Object.values(AI_SCHEDULE_MODE);
const AI_ASSIGNMENT_MODE_VALUES = Object.values(AI_ASSIGNMENT_MODE);

/** The only review-request delays the frontend offers and the backend schedules. */
export const SUPPORTED_REVIEW_REQUEST_DELAY_MINUTES = [30, 60, 120] as const;

/** The clinic languages the product has (settings audit 2026-12-11, T-12). */
export const SUPPORTED_CLINIC_LANGUAGES = ['ar', 'en'] as const;

/** Longest after-hours text (mirrors `AI_AFTER_HOURS_MESSAGE_MAX`). */
export const AI_AFTER_HOURS_MESSAGE_MAX_LENGTH = 1000;

/** The only supported reminder lead times, in minutes: 1 day, 3 hours, 1 hour. */
export const SUPPORTED_REMINDER_LEAD_MINUTES = [1440, 180, 60] as const;

export class UpdateTenantSettingsDto {
  @ApiPropertyOptional({
    description:
      'Deprecated — stored but has no effect: a booking is confirmed at once unless an online payment is due (then on payment). There is no staff-approval step. Accepted for older clients only.',
    enum: ['AUTO', 'MANUAL'],
    example: 'AUTO',
    deprecated: true,
  })
  /**
   * Deprecated (WhatsApp journey audit, gap 2): no booking path reads it, and
   * the dashboard no longer offers it. Still validated and stored so older
   * clients keep working.
   */
  @IsOptional()
  @IsIn(['AUTO', 'MANUAL'])
  bookingConfirmation?: string;

  @ApiPropertyOptional({
    description: 'Whether payment is required to confirm a booking.',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  paymentRequired?: boolean;

  @ApiPropertyOptional({
    description:
      'Number of hours before the appointment within which cancellation is blocked. 0 = always allowed. Maximum 720 hours (30 days).',
    minimum: 0,
    maximum: 720,
    example: 24,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(720) // up to 30 days
  cancellationHours?: number;

  @ApiPropertyOptional({
    description:
      'Deprecated — stored but has no effect: nothing sends a message on this delay. Post-visit review requests use reviewRequestDelayMinutes. Accepted for older clients only.',
    minimum: 0,
    maximum: 10080,
    example: 360,
    deprecated: true,
  })
  /**
   * Deprecated (WhatsApp journey audit, gap 3): no code path reads it and no
   * screen offers it. Still validated and stored so older clients keep working.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10080) // up to 7 days
  feedbackDelayMinutes?: number;

  @ApiPropertyOptional({
    description:
      'Which delays (in minutes, after the consultation ENDS) to send a post-visit WhatsApp review/feedback request at. Any subset of 30/60/120; each selected value sends its own independent, idempotent request. Omit or send `[]` to never send one automatically.',
    type: [Number],
    enum: SUPPORTED_REVIEW_REQUEST_DELAY_MINUTES,
    example: [30, 120],
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn([...SUPPORTED_REVIEW_REQUEST_DELAY_MINUTES], { each: true })
  @ArrayMaxSize(BULK_IDS_MAX)
  reviewRequestDelayMinutes?: number[];

  @ApiPropertyOptional({
    description:
      "The clinic's language: the WhatsApp template variant for a patient with no saved language, and the language of invoices and of emails to the clinic. Only `ar` and `en` exist — every reader falls back to Arabic for anything else, so anything else is refused.",
    enum: SUPPORTED_CLINIC_LANGUAGES,
    example: 'ar',
  })
  @IsOptional()
  @IsIn([...SUPPORTED_CLINIC_LANGUAGES])
  defaultLanguage?: string;

  @ApiPropertyOptional({
    description:
      'Default currency code (ISO 4217) used for billing and invoices.',
    example: 'SAR',
    minLength: 3,
    maxLength: 3,
    pattern: '^[A-Z]{3}$',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsString()
  // Bookings copy this into `appointments.currency` (varchar(3)); anything but a
  // 3-letter code used to be accepted here and then fail the booking INSERT.
  @Matches(CURRENCY_CODE_PATTERN, {
    message: 'currency must be a 3-letter ISO 4217 code such as SAR',
  })
  currency?: string;

  @ApiPropertyOptional({
    description:
      'Whether the WhatsApp AI chatbot is enabled for this clinic. When true, incoming WhatsApp messages are routed to the AI booking assistant.',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  botEnabled?: boolean;

  @ApiPropertyOptional({
    description:
      'How many minutes the WhatsApp AI stays silent on a conversation after a staff member replies to it (automatic human takeover). 0 — the default — turns automatic takeover off. Maximum 1440 (24 hours).',
    minimum: 0,
    maximum: 1440,
    example: 30,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  aiHumanTakeoverMinutes?: number;

  @ApiPropertyOptional({
    description:
      "When the WhatsApp AI may answer relative to the clinic's working hours (branch `working_hours` in the branch timezone): `ALWAYS` (default), `WORKING_HOURS` (only while open) or `OUTSIDE_WORKING_HOURS` (only while closed). Has no effect while the clinic has no working hours configured.",
    enum: AI_SCHEDULE_MODE_VALUES,
    example: 'ALWAYS',
  })
  @IsOptional()
  @IsIn(AI_SCHEDULE_MODE_VALUES)
  aiScheduleMode?: string;

  @ApiPropertyOptional({
    description:
      'Which conversations the WhatsApp AI answers: `ALL` (default) or `ASSIGNED_ONLY` — only conversations staff have assigned to the AI.',
    enum: AI_ASSIGNMENT_MODE_VALUES,
    example: 'ALL',
  })
  @IsOptional()
  @IsIn(AI_ASSIGNMENT_MODE_VALUES)
  aiAssignmentMode?: string;

  @ApiPropertyOptional({
    description:
      'Optional after-hours WhatsApp reply. With `aiScheduleMode = WORKING_HOURS`, a patient who writes while the clinic is closed gets this text (never an AI answer), at most once per conversation per closed period. Send an empty string or null to remove it (then nothing is sent, as before). Max 1000 characters.',
    maxLength: AI_AFTER_HOURS_MESSAGE_MAX_LENGTH,
    nullable: true,
    example:
      'We are closed now. We open Sunday–Thursday 9:00–17:00 and will reply then.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(AI_AFTER_HOURS_MESSAGE_MAX_LENGTH)
  aiAfterHoursMessage?: string | null;

  @ApiPropertyOptional({
    description:
      'Whether a staff member must have a configured working window (staff schedule ∩ branch working hours, or a calendar slot) before they can be booked at a given time. When false (the default), a staff member with nothing configured for that day has no working-hours constraint — holidays, time off, blocked periods and double-booking are still enforced. Turn this on once the clinic maintains its schedules.',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  enforceStaffWorkingHours?: boolean;

  @ApiPropertyOptional({
    description:
      'Whether this clinic is listed by the PUBLIC (anonymous) booking assistant on the platform website. ' +
      'When false — the default — the clinic is invisible to `list_cities`, `search_clinics` and every public booking tool, ' +
      'and no anonymous visitor can book with it. Turn it on once branches, services and staff schedules are configured.\n\n' +
      "This flag is the ONLY database proof of public bookability the chatbot accepts. A clinic's Knowledge base may describe " +
      'its address, hours and services, but it can never make the clinic bookable — that decision lives here and nowhere else.',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  publicBookingEnabled?: boolean;

  @ApiPropertyOptional({
    description:
      'Whether a patient can cancel their own appointment from their private action link, with no sign-in. When false — the default — self-service cancellation is unavailable and the clinic cancellation window (cancellationHours) has no self-service path to enforce.',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  selfCancellationEnabled?: boolean;

  @ApiPropertyOptional({
    description:
      'Whether a patient can reschedule their own appointment from their private action link, with no sign-in. When false — the default — self-service rescheduling is unavailable.',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  selfRescheduleEnabled?: boolean;

  @ApiPropertyOptional({
    description:
      'Whether automated appointment reminders are sent to patients. When false — the default — no reminder is ever scheduled, regardless of reminderLeadMinutes.',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  remindersEnabled?: boolean;

  @ApiPropertyOptional({
    description:
      'How many minutes before an appointment to send a reminder. Only the fixed supported set is accepted: 1440 (1 day), 180 (3 hours), 60 (1 hour) — free-form offsets are rejected.',
    example: [1440, 60],
    type: [Number],
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(SUPPORTED_REMINDER_LEAD_MINUTES, { each: true })
  @ArrayMaxSize(BULK_IDS_MAX)
  reminderLeadMinutes?: number[];
}
