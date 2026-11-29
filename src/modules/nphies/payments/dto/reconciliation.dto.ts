import { Type } from 'class-transformer';
import {
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

/** Payment reconciliation DTOs (spec 020, T159, T160). No tenant, environment, status or claim field. */

export class ResolveMismatchDto {
  @IsIn(['ACCEPTED_WITH_REASON', 'HELD_FOR_PAYER', 'DUPLICATE_IGNORED'])
  resolution!: 'ACCEPTED_WITH_REASON' | 'HELD_FOR_PAYER' | 'DUPLICATE_IGNORED';

  @IsString()
  @Matches(/^[A-Z][A-Z0-9_]{1,63}$/)
  reasonCode!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class ConfirmReceiptDto {
  /** The amount that reached the bank, entered by the user. Two decimals at most. */
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  receivedAmount!: number;

  /** Required when the amount differs from the payment amount. */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class ListReconciliationsQueryDto {
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z_]{3,40}$/)
  status?: string;
}
