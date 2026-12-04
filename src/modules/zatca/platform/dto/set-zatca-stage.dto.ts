import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

import type { ZatcaStage } from '../../../../entities/Payments/TenantTaxProfile';

const STAGES: ZatcaStage[] = ['OFF', 'SIMULATION', 'PRODUCTION'];

export class SetZatcaStageDto {
  @ApiPropertyOptional({ enum: STAGES })
  @IsOptional()
  @IsIn(STAGES)
  stage?: ZatcaStage;

  @ApiPropertyOptional({ description: 'VAT on the clinic’s new invoices.' })
  @IsOptional()
  @IsBoolean()
  vatInvoicing?: boolean;

  @ApiProperty({ description: 'Why; kept in the activity log.' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;

  @ApiPropertyOptional({
    description:
      'Production: the provider plan was checked to cover one more connected account.',
  })
  @IsOptional()
  @IsBoolean()
  enterpriseCapacityConfirmed?: boolean;

  @ApiPropertyOptional({
    description:
      'Production, for a clinic with insured invoices: those are held and cannot be printed.',
  })
  @IsOptional()
  @IsBoolean()
  insuredHoldAccepted?: boolean;
}
