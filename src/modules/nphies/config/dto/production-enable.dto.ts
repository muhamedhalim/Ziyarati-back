import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

const CODE = /^[A-Z0-9_]{1,64}$/;

/** Body of `production-enable` (the REQUEST) and `production-disable` (spec 020, T170, Principle C). */
export class ProductionSwitchDto {
  @ApiProperty({ description: 'A reason code, e.g. GO_LIVE. Not free text.' })
  @IsString()
  @Matches(CODE, { message: 'reasonCode must be A-Z, 0-9 and underscore' })
  reasonCode!: string;

  @ApiProperty({
    description:
      'References to the evidence (a ticket or file id), never the document itself.',
    type: [String],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(255, { each: true })
  evidenceRefs!: string[];
}
