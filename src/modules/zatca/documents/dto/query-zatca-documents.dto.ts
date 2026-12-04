import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

import {
  ZATCA_DOCUMENT_STATUSES,
  type ZatcaDocumentStatus,
  type ZatcaDocumentType,
} from '../../../../entities/Zatca/ZatcaDocument';

const TYPES: ZatcaDocumentType[] = [
  'SIMPLIFIED_INVOICE',
  'SIMPLIFIED_CREDIT_NOTE',
];

export class QueryZatcaDocumentsDto {
  @ApiPropertyOptional({ enum: ZATCA_DOCUMENT_STATUSES })
  @IsOptional()
  @IsIn(ZATCA_DOCUMENT_STATUSES)
  status?: ZatcaDocumentStatus;

  @ApiPropertyOptional({ enum: TYPES })
  @IsOptional()
  @IsIn(TYPES)
  documentType?: ZatcaDocumentType;

  @ApiPropertyOptional({
    description: 'Only documents somebody should look at.',
  })
  @IsOptional()
  @Transform(({ value }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  attention?: boolean;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  invoiceId?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10_000)
  page: number = 1;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}
