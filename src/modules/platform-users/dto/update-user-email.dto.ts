import { Transform } from 'class-transformer';
import { IsEmail, IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * The ONLY field this endpoint accepts. The global ValidationPipe runs with
 * `whitelist` + `forbidNonWhitelisted`, so any other property (tenant, roles,
 * is_active, id, password…) is rejected with 400 — no mass assignment.
 */
export class UpdateUserEmailDto {
  @ApiProperty({ example: 'sara.ali@clinic.example' })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsString()
  @MaxLength(254)
  @IsEmail({ allow_display_name: false, require_tld: true })
  email!: string;
}
