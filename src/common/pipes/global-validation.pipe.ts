import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';

/**
 * The app-wide ValidationPipe (main.ts and the e2e app both install it).
 *
 * `enableImplicitConversion` stays on — query strings rely on it for numbers
 * and booleans — but it has one bad edge: a field typed `string` is converted
 * with `String(value)` BEFORE validation, so `{"name": {}}` became the string
 * "[object Object]" and passed `@IsString()` (BUG-04, any DTO, any route).
 *
 * Rather than flip the flag (every DTO without an explicit `@Type` would
 * change behaviour), this refuses exactly that case after the normal
 * transform: wherever the raw input held an object or array and the
 * transformed DTO now holds a string, the request is a 400. Numbers and
 * booleans arriving as strings, and everything else, behave as before.
 */
export class GlobalValidationPipe extends ValidationPipe {
  constructor() {
    super({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
  }

  override async transform(value: unknown, metadata: ArgumentMetadata): Promise<unknown> {
    const result: unknown = await super.transform(value, metadata);
    const paths = stringifiedStructures(value, result);
    if (paths.length > 0) {
      throw new BadRequestException(paths.map((p) => `${p} must be a string`));
    }
    return result;
  }
}

const isStructure = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v);

/** Paths where an object/array in `raw` came out of the transform as a string. */
export function stringifiedStructures(raw: unknown, out: unknown, path = ''): string[] {
  if (!isStructure(raw)) return [];
  if (typeof out === 'string') return [path || 'value'];
  if (!isStructure(out)) return [];
  const found: string[] = [];
  for (const key of Object.keys(raw)) {
    found.push(
      ...stringifiedStructures(raw[key], (out as Record<string, unknown>)[key], path ? `${path}.${key}` : key),
    );
  }
  return found;
}
