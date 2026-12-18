import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  Equals,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { BULK_IDS_MAX } from '../../../common/validators/limits';
import { ValidPhone } from '../../../common/validators/phone';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotBefore } from '../../../common/validators/date-range';
import { UNCATEGORIZED_CATEGORY_ID } from '../../services/branch-catalog';

const CATEGORY_ID_DESCRIPTION = `A main category id from \`GET /public/booking/categories\`, or \`${UNCATEGORIZED_CATEGORY_ID}\` for the services the clinic never categorised.`;

/**
 * `POST /public/booking/session` — both fields optional, so a body-less call (every existing
 * caller) behaves exactly as before.
 */
export class BookingSessionDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "The chat widget's conversation. Adopted as the booking session ONLY if it is this guest's own; anything else is ignored.",
  })
  @IsOptional()
  @IsUUID()
  conversationId?: string;

  @ApiPropertyOptional({
    description:
      'Start a brand-new conversation instead of resuming the current one.',
  })
  @IsOptional()
  @IsBoolean()
  fresh?: boolean;
}

/** contracts/public-surfaces.md §B `POST /public/booking/select/clinic`. */
export class SelectClinicDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  clinicId!: string;
}

/** `POST /public/booking/select/branch`. */
export class SelectBranchDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  branchId!: string;
}

/** `POST /public/booking/select/service`. */
export class SelectServiceDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  @ArrayMaxSize(BULK_IDS_MAX)
  serviceIds!: string[];

  /** The category step's choice: every service must sit under it (checked, then enforced at confirm). */
  @ApiPropertyOptional({ description: CATEGORY_ID_DESCRIPTION })
  @IsOptional()
  @ValidateIf(
    (o: SelectServiceDto) => o.categoryId !== UNCATEGORIZED_CATEGORY_ID,
  )
  @IsUUID()
  categoryId?: string;
}

/**
 * `POST /public/booking/select/doctor` — `{ staffId }` (a specific doctor) or, spec 022 T040,
 * `{ any: true }` (any available doctor). Exactly one of the two.
 */
export class SelectDoctorDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @ValidateIf((o: SelectDoctorDto) => o.any !== true)
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({
    description:
      'Book with any available doctor at the branch who performs the selected services. The doctor is assigned when a time is chosen.',
  })
  @IsOptional()
  @Equals(true)
  any?: true;
}

/** `POST /public/booking/select/slot`. */
export class SelectSlotDto {
  @ApiProperty({ description: 'ISO-8601 start time.' })
  @IsISO8601()
  startAt!: string;
}

/** `GET /public/booking/availability` query. */
export class PublicBookingAvailabilityQueryDto {
  @ApiProperty({ description: 'Start date (YYYY-MM-DD).' })
  @IsDateString()
  from!: string;

  @ApiProperty({ description: 'End date (YYYY-MM-DD), capped server-side.' })
  @IsDateString()
  @IsNotBefore('from')
  to!: string;
}

/**
 * `GET /public/booking/services` and `GET /public/booking/doctors`. Absent (the default): the
 * list is narrowed by the other half of the selection — services by the selected doctor, doctors
 * by the selected services. `branch`: the whole branch, for whichever is chosen first. Never an
 * authorization input: the branch and clinic still come from the server-owned selection.
 */
export class PublicBookingListQueryDto {
  @ApiPropertyOptional({ enum: ['branch'] })
  @IsOptional()
  @IsIn(['branch'])
  scope?: 'branch';
}

/** `GET /public/booking/services` — the list scope, and optionally one main category. */
export class PublicBookingServicesQueryDto extends PublicBookingListQueryDto {
  @ApiPropertyOptional({ description: CATEGORY_ID_DESCRIPTION })
  @IsOptional()
  @ValidateIf(
    (o: PublicBookingServicesQueryDto) =>
      o.categoryId !== UNCATEGORIZED_CATEGORY_ID,
  )
  @IsUUID()
  categoryId?: string;
}

/** `POST /public/booking/confirm`. */
export class ConfirmBookingDto {
  @ApiProperty({ maxLength: 200 })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  fullName!: string;

  @ApiProperty({
    description:
      'Phone in international format (E.164). National spellings such as 0512345678 are normalised using the Saudi default; the stored value is always +<country><number>.',
    example: '+966512345678',
    maxLength: 16,
  })
  @ValidPhone()
  phone!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  hasInsurance?: boolean;

  @ApiPropertyOptional({ maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}
