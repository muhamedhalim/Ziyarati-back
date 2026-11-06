import { BadRequestException } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, ValidateNested } from 'class-validator';

import { GlobalValidationPipe, stringifiedStructures } from './global-validation.pipe';

class Inner {
  @IsString()
  label!: string;
}

class Dto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsInt()
  limit?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => Inner)
  inner?: Inner;
}

describe('GlobalValidationPipe', () => {
  const pipe = new GlobalValidationPipe();
  const run = (value: unknown, type: 'body' | 'query' = 'body') =>
    pipe.transform(value, { type, metatype: Dto, data: undefined });

  // BUG-04: implicit conversion used to turn these into "[object Object]" / "a,b" and pass @IsString.
  it.each([
    ['an object', { name: { a: 1 } }, 'name must be a string'],
    ['an empty object', { name: {} }, 'name must be a string'],
    ['an array', { name: ['a', 'b'] }, 'name must be a string'],
    ['a nested object', { inner: { label: { x: 1 } } }, 'inner.label must be a string'],
  ])('refuses %s where a string is declared', async (_n, body, message) => {
    const err = await run(body).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({ message: [message] });
  });

  it('keeps implicit conversion for query numbers and booleans', async () => {
    await expect(run({ limit: '20', isActive: 'true', name: 'x' }, 'query')).resolves.toMatchObject({
      limit: 20,
      isActive: true,
      name: 'x',
    });
  });

  it('still accepts a plain string and a number for a string field (unchanged behaviour)', async () => {
    await expect(run({ name: 'Booking widget' })).resolves.toMatchObject({ name: 'Booking widget' });
    await expect(run({ name: 5 })).resolves.toMatchObject({ name: '5' });
  });

  it('still rejects unknown fields (whitelist + forbidNonWhitelisted)', async () => {
    await expect(run({ name: 'x', bogus: 1 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('leaves untyped bodies (Object metatype) alone', async () => {
    const body = { config: { nested: { deep: true } } };
    await expect(pipe.transform(body, { type: 'body', metatype: Object, data: undefined })).resolves.toEqual(body);
  });

  it('stringifiedStructures ignores Dates and matching structures', () => {
    const d = new Date();
    expect(stringifiedStructures({ at: d }, { at: d.toISOString() })).toEqual([]);
    expect(stringifiedStructures({ a: { b: 1 } }, { a: { b: 1 } })).toEqual([]);
  });
});
