import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsISO8601,
  IsString,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';

import { toAsciiDigits } from '../../../common/validators/digits';

/** Trimmed; Arabic-Indic digits become ASCII; an empty string means "not given". */
const Clean = () =>
  Transform(({ value }) => {
    if (typeof value !== 'string') return value as unknown;
    const text = toAsciiDigits(value.trim());
    return text === '' ? null : text;
  });

/** Required for a VAT-registered clinic; otherwise optional but still checked when given. */
const NeededWhenRegistered = (field: keyof UpdateTaxProfileDto) =>
  ValidateIf(
    (dto: UpdateTaxProfileDto) =>
      dto.vatRegistered === true || dto[field] != null,
  );

const Optional = (field: keyof UpdateTaxProfileDto) =>
  ValidateIf((dto: UpdateTaxProfileDto) => dto[field] != null);

/** The whole tax identity: each save replaces it with a new version. */
export class UpdateTaxProfileDto {
  @ApiProperty()
  @IsBoolean()
  vatRegistered!: boolean;

  @ApiPropertyOptional({ example: '300000000000003' })
  @Clean()
  @NeededWhenRegistered('vatNumber')
  @Matches(/^3\d{13}3$/, {
    message: 'vatNumber must be 15 digits, starting and ending with 3',
  })
  vatNumber?: string | null;

  @ApiPropertyOptional({ example: '2026-01-01', format: 'date' })
  @Clean()
  @NeededWhenRegistered('vatEffectiveFrom')
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'vatEffectiveFrom must be a date (YYYY-MM-DD)',
  })
  @IsISO8601({ strict: true })
  vatEffectiveFrom?: string | null;

  @ApiPropertyOptional()
  @Clean()
  @NeededWhenRegistered('legalNameAr')
  @IsString()
  @MaxLength(255)
  legalNameAr?: string | null;

  @ApiPropertyOptional()
  @Clean()
  @Optional('legalNameEn')
  @IsString()
  @MaxLength(255)
  legalNameEn?: string | null;

  @ApiPropertyOptional({ example: '1010010000' })
  @Clean()
  @NeededWhenRegistered('crNumber')
  @Matches(/^\d{10}$/, { message: 'crNumber must be exactly 10 digits' })
  crNumber?: string | null;

  @ApiPropertyOptional({ example: '1234' })
  @Clean()
  @NeededWhenRegistered('buildingNumber')
  @Matches(/^\d{4}$/, { message: 'buildingNumber must be exactly 4 digits' })
  buildingNumber?: string | null;

  @ApiPropertyOptional()
  @Clean()
  @NeededWhenRegistered('street')
  @IsString()
  @MaxLength(255)
  street?: string | null;

  @ApiPropertyOptional()
  @Clean()
  @Optional('additionalStreet')
  @IsString()
  @MaxLength(255)
  additionalStreet?: string | null;

  @ApiPropertyOptional()
  @Clean()
  @NeededWhenRegistered('district')
  @IsString()
  @MaxLength(128)
  district?: string | null;

  @ApiPropertyOptional()
  @Clean()
  @NeededWhenRegistered('city')
  @IsString()
  @MaxLength(128)
  city?: string | null;

  @ApiPropertyOptional({ example: '12345' })
  @Clean()
  @NeededWhenRegistered('postalCode')
  @Matches(/^\d{5}$/, { message: 'postalCode must be exactly 5 digits' })
  postalCode?: string | null;

  @ApiPropertyOptional()
  @Clean()
  @Optional('province')
  @IsString()
  @MaxLength(128)
  province?: string | null;

  @ApiPropertyOptional()
  @Clean()
  @Optional('businessCategory')
  @IsString()
  @MaxLength(100)
  businessCategory?: string | null;
}
