import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import {
  GeocodeReverseQueryDto,
  GeocodeSearchQueryDto,
} from './geocode-query.dto';

async function check<T extends object>(cls: new () => T, q: object) {
  const dto = plainToInstance(cls, q, { enableImplicitConversion: true });
  return {
    dto,
    errors: (await validate(dto as object)).map((e) => e.property),
  };
}

describe('geocode query DTOs', () => {
  it('accepts valid reverse coordinates as numbers', async () => {
    const { dto, errors } = await check(GeocodeReverseQueryDto, {
      lat: '24.7136',
      lng: '46.6753',
      lang: 'ar',
    });
    expect(errors).toEqual([]);
    expect(dto.lat).toBe(24.7136);
  });
  it.each([
    ['91', '10'],
    ['10', '181'],
    ['', '10'],
    ['abc', '10'],
  ])('rejects %s,%s', async (lat, lng) => {
    const { errors } = await check(GeocodeReverseQueryDto, {
      lat,
      lng,
      lang: 'en',
    });
    expect(errors.length).toBeGreaterThan(0);
  });
  it('rejects unsupported language', async () => {
    expect(
      (await check(GeocodeReverseQueryDto, { lat: '1', lng: '1', lang: 'fr' }))
        .errors,
    ).toContain('lang');
  });
  it('search: bias optional, query length enforced', async () => {
    expect(
      (
        await check(GeocodeSearchQueryDto, {
          q: 'olaya',
          lang: 'en',
          biasLat: '24.7',
          biasLng: '46.6',
        })
      ).errors,
    ).toEqual([]);
    expect(
      (await check(GeocodeSearchQueryDto, { q: 'ab', lang: 'en' })).errors,
    ).toContain('q');
  });
});
