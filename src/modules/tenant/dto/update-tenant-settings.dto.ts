import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/** The only review-request delays the frontend offers and the backend schedules. */
export const SUPPORTED_REVIEW_REQUEST_DELAY_MINUTES = [30, 60, 120] as const;

export class UpdateTenantSettingsDto {
  @ApiPropertyOptional({
    description:
      '`AUTO` — bookings are confirmed instantly without staff intervention. `MANUAL` — each booking requires explicit approval by a staff member.',
    enum: ['AUTO', 'MANUAL'],
    example: 'AUTO',
  })
  /** How bookings are confirmed: automatically or manually by staff. */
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
      'Which delays (in minutes, after the consultation ENDS) to send a post-visit WhatsApp review/feedback request at. Any subset of 30/60/120; each selected value sends its own independent, idempotent request. Omit or send `[]` to never send one automatically.',
    type: [Number],
    enum: SUPPORTED_REVIEW_REQUEST_DELAY_MINUTES,
    example: [30, 120],
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn([...SUPPORTED_REVIEW_REQUEST_DELAY_MINUTES], { each: true })
  reviewRequestDelayMinutes?: number[];

  @ApiPropertyOptional({
    description:
      'Default currency code (ISO 4217) used for billing and invoices.',
    example: 'SAR',
    maxLength: 10,
  })
  @IsOptional()
  @IsString()
  @MaxLength(10)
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
}
