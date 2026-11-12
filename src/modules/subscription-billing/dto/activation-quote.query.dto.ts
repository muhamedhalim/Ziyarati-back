import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

/** `GET /subscriptions/activation-quote` — which plan the clinic is about to subscribe to. */
export class ActivationQuoteQueryDto {
  @ApiProperty({ description: 'The plan to price.', format: 'uuid' })
  @IsUUID()
  planId!: string;
}
