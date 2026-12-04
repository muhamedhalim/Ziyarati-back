import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

import { toAsciiDigits } from '../../../../common/validators/digits';

const Digits = () =>
  Transform(({ value }) =>
    typeof value === 'string'
      ? toAsciiDigits(value.trim())
      : (value as unknown),
  );

export class RenewZatcaDeviceDto {
  @ApiProperty({
    description: 'One-time password from the Fatoora portal; never stored',
    example: '123456',
  })
  @Digits()
  @Matches(/^\d{6}$/, { message: 'otp must be 6 digits' })
  otp!: string;
}

export class RegisterZatcaDeviceDto extends RenewZatcaDeviceDto {
  @ApiPropertyOptional({
    description: 'Omit for the clinic-wide default device',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string | null;
}

export class RevokeZatcaDeviceDto {
  @ApiProperty()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() : (value as unknown),
  )
  @IsString()
  @MinLength(3)
  @MaxLength(255)
  reason!: string;
}
