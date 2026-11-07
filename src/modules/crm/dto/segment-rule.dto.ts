import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsOptional, registerDecorator } from 'class-validator';
import { BIGINT_SAFE_MAX } from '../../../common/validators/limits';

import { SegmentField, SegmentOperator } from '../segment.constants';

/** Longest text a rule may compare against (names, sources, tags). */
export const SEGMENT_TEXT_VALUE_MAX = 255;

/**
 * A rule value is bound as a SQL parameter, so it must be a boolean, a FINITE
 * number within safe-integer range (NaN/Infinity/1e308 would reach Postgres as
 * a bind error = 500), or a bounded string.
 */
function IsSegmentValue() {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isSegmentValue',
      target: object.constructor,
      propertyName,
      options: {
        message: `value must be a boolean, a finite number, or text of at most ${SEGMENT_TEXT_VALUE_MAX} characters`,
      },
      validator: {
        validate: (v: unknown) =>
          typeof v === 'boolean' ||
          (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= BIGINT_SAFE_MAX) ||
          (typeof v === 'string' && v.length <= SEGMENT_TEXT_VALUE_MAX),
      },
    });
  };
}

/**
 * One condition in a `CustomerSegment.rules` array. `field`/`op` are the
 * closed vocabulary (R8) — `SegmentQueryBuilder` re-validates both are a
 * known member and that `op` is one this `field` actually supports; this DTO
 * only pins the TYPE (a real enum member, never an arbitrary string).
 */
export class SegmentRuleDto {
  @ApiProperty({ enum: SegmentField })
  @IsEnum(SegmentField)
  field!: SegmentField;

  @ApiProperty({ enum: SegmentOperator })
  @IsEnum(SegmentOperator)
  op!: SegmentOperator;

  @ApiProperty({
    description:
      'Bound as a query parameter, never as SQL text. Type depends on the field.',
    required: false,
  })
  @IsOptional()
  @IsSegmentValue()
  value?: string | number | boolean;
}
