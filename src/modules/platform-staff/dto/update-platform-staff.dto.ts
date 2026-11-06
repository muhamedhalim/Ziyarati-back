import { IsOptional, IsString, MaxLength } from 'class-validator';
<<<<<<< HEAD
=======
import { ValidOptionalPhone } from '../../../common/validators/phone';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
import { ApiPropertyOptional } from '@nestjs/swagger';

/** Allowed profile fields only — never email, role, or status. */
export class UpdatePlatformStaffDto {
  @ApiPropertyOptional({ example: 'Sara Al-Amin', maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  fullName?: string;

  @ApiPropertyOptional({ example: '+966509876543', maxLength: 20 })
  @IsOptional()
<<<<<<< HEAD
  @IsString()
  @MaxLength(20)
=======
  @ValidOptionalPhone()
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  phone?: string;

  @ApiPropertyOptional({ example: 'en', maxLength: 10 })
  @IsOptional()
  @IsString()
  @MaxLength(10)
  preferredLocale?: string;
}
