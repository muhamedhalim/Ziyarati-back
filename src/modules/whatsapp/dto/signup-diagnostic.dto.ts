import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * The closed vocabulary of browser-side Embedded Signup stages. Everything
 * the dialog does happens in the clinic's browser and at Meta, so before
 * these existed a failed attempt left NO trace in the API logs (production,
 * Dec 2026: repeated "it doesn't connect" with zero `/complete` requests).
 */
export const SIGNUP_DIAGNOSTIC_EVENTS = [
  'META_SDK_LOAD_STARTED',
  'META_SDK_LOADED',
  'META_SDK_LOAD_FAILED',
  'META_SDK_INIT_STARTED',
  'META_SDK_INITIALIZED',
  'META_SDK_INIT_FAILED',
  'META_LOGIN_STARTED',
  'META_LOGIN_CALLBACK',
  'META_LOGIN_TIMEOUT',
  'META_SIGNUP_EVENT_RECEIVED',
  'META_SIGNUP_FINISHED',
  'META_SIGNUP_CANCELLED',
  'META_SIGNUP_ERROR',
  'META_SIGNUP_CODE_MISSING',
  'META_SIGNUP_WABA_MISSING',
  'META_BACKEND_EXCHANGE_STARTED',
  'META_BACKEND_EXCHANGE_SUCCEEDED',
  'META_BACKEND_EXCHANGE_FAILED',
] as const;
export type SignupDiagnosticEvent = (typeof SIGNUP_DIAGNOSTIC_EVENTS)[number];

/** Closed-vocabulary tokens only: FB statuses, event/step names, origins. */
const TOKEN_RE = /^[A-Za-z0-9_.:/-]{1,100}$/;
const META_ID_RE = /^\d{1,32}$/;

/**
 * One browser-side breadcrumb of an Embedded Signup attempt.
 *
 * SECURITY: there is deliberately no field that could carry the authorization
 * code, an access token or a cookie, and every free-form field is shape-
 * checked (unknown properties are rejected by the global ValidationPipe).
 * Meta's own `error_message` is the only prose accepted; it is length-capped
 * here and scrubbed again before it is logged.
 */
export class SignupDiagnosticDto {
  @ApiProperty({
    description:
      'Random id the browser generates per Connect click; groups the events of one attempt.',
    format: 'uuid',
  })
  @IsUUID()
  attemptId!: string;

  @ApiProperty({ enum: SIGNUP_DIAGNOSTIC_EVENTS })
  @IsIn(SIGNUP_DIAGNOSTIC_EVENTS as unknown as string[])
  event!: SignupDiagnosticEvent;

  @ApiPropertyOptional({
    description:
      'Closed-vocabulary detail: FB login status, postMessage event name, error type, page origin.',
    example: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
  })
  @IsOptional()
  @IsString()
  @Matches(TOKEN_RE)
  detail?: string;

  @ApiPropertyOptional({
    description: 'Requested flow: "coexistence" or "standard".',
  })
  @IsOptional()
  @IsIn(['coexistence', 'standard'])
  flow?: 'coexistence' | 'standard';

  @ApiPropertyOptional({
    description: "Meta's `current_step` when the dialog was abandoned.",
    example: 'PHONE_NUMBER_SETUP',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_]{1,64}$/)
  step?: string;

  @ApiPropertyOptional({ description: "Meta's numeric `error_code`." })
  @IsOptional()
  @IsInt()
  metaErrorCode?: number;

  @ApiPropertyOptional({ description: "Meta's `error_message` (capped)." })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  metaErrorMessage?: string;

  @ApiPropertyOptional({
    description:
      "Meta's dialog `session_id` — what Meta support asks for when a dialog error is reported.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,128}$/)
  metaSessionId?: string;

  @ApiPropertyOptional({ description: 'WABA id the dialog reported.' })
  @IsOptional()
  @Matches(META_ID_RE)
  wabaId?: string;

  @ApiPropertyOptional({ description: 'Phone number id the dialog reported.' })
  @IsOptional()
  @Matches(META_ID_RE)
  phoneNumberId?: string;

  @ApiPropertyOptional({
    description:
      'The `requestId` of a failed `/complete` response, to join the two log lines.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @ApiPropertyOptional({
    description: 'Error code of a failed `/complete` response.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z0-9_]{1,64}$/)
  errorCode?: string;

  @ApiPropertyOptional({
    description: 'Milliseconds since the Connect click.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(86_400_000)
  elapsedMs?: number;
}
