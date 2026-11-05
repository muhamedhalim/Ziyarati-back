import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { CreateBranchDto } from './create-branch.dto';
import { UpdateBranchDto } from './update-branch.dto';

async function check<T extends object>(cls: new () => T, body: object) {
  const dto = plainToInstance(cls, body, { enableImplicitConversion: true });
  return { dto, errors: await validate(dto as object) };
}
const props = (errors: { property: string }[]) => errors.map((e) => e.property);

describe('Branch DTO — map location validation', () => {
  it('accepts a valid coordinate pair and structured address', async () => {
    const { dto, errors } = await check(CreateBranchDto, {
      name: 'Main',
      latitude: 24.7136,
      longitude: 46.6753,
      district: '  Olaya  ',
      postalCode: '12211',
      countryCode: 'sa',
    });
    expect(errors).toEqual([]);
    expect(dto.district).toBe('Olaya');
    expect(dto.countryCode).toBe('SA');
  });

  it('accepts the boundary values', async () => {
    for (const [latitude, longitude] of [
      [90, 180],
      [-90, -180],
      [0, 0],
    ]) {
      const { errors } = await check(CreateBranchDto, {
        name: 'Main',
        latitude,
        longitude,
      });
      expect(errors).toEqual([]);
    }
  });

  it('keeps every location field optional (existing branches stay valid)', async () => {
    expect((await check(CreateBranchDto, { name: 'Main' })).errors).toEqual([]);
    expect((await check(UpdateBranchDto, { isActive: false })).errors).toEqual(
      [],
    );
  });

  it.each([90.0001, -90.0001, 1000])(
    'rejects latitude %s',
    async (latitude) => {
      const { errors } = await check(CreateBranchDto, {
        name: 'Main',
        latitude,
        longitude: 10,
      });
      expect(props(errors)).toContain('latitude');
    },
  );

  it.each([180.0001, -180.0001, 999])(
    'rejects longitude %s',
    async (longitude) => {
      const { errors } = await check(CreateBranchDto, {
        name: 'Main',
        latitude: 10,
        longitude,
      });
      expect(props(errors)).toContain('longitude');
    },
  );

  it.each(['abc', '', '24.7', true, {}, [1]])(
    'rejects a non-number latitude (%j) instead of coercing it',
    async (latitude) => {
      const { errors } = await check(CreateBranchDto, {
        name: 'Main',
        latitude,
        longitude: 10,
      });
      expect(props(errors)).toContain('latitude');
    },
  );

  it('rejects NaN and Infinity', async () => {
    const nan = await check(CreateBranchDto, {
      name: 'Main',
      latitude: NaN,
      longitude: 10,
    });
    const inf = await check(CreateBranchDto, {
      name: 'Main',
      latitude: 10,
      longitude: Infinity,
    });
    expect(props(nan.errors)).toContain('latitude');
    expect(props(inf.errors)).toContain('longitude');
  });

  it('rejects more than 7 decimal places', async () => {
    const { errors } = await check(CreateBranchDto, {
      name: 'Main',
      latitude: 24.12345678,
      longitude: 46.1,
    });
    expect(props(errors)).toContain('latitude');
  });

  it('rejects a latitude without a longitude, and the reverse', async () => {
    const a = await check(CreateBranchDto, { name: 'Main', latitude: 24.7 });
    const b = await check(CreateBranchDto, { name: 'Main', longitude: 46.7 });
    expect(props(a.errors)).toContain('latitude');
    expect(props(b.errors)).toContain('longitude');
  });

  it('rejects a half-null pair but allows null/null to clear the location', async () => {
    const half = await check(UpdateBranchDto, {
      latitude: null,
      longitude: 46.7,
    });
    expect(props(half.errors)).toContain('longitude');
    const clear = await check(UpdateBranchDto, {
      latitude: null,
      longitude: null,
    });
    expect(clear.errors).toEqual([]);
  });

  it('turns blank text fields into null so the owner can clear them', async () => {
    const { dto, errors } = await check(UpdateBranchDto, {
      district: '   ',
      postalCode: '',
      countryCode: ' ',
    });
    expect(errors).toEqual([]);
    expect(dto.district).toBeNull();
    expect(dto.postalCode).toBeNull();
    expect(dto.countryCode).toBeNull();
  });

  it('enforces field lengths and the country code format', async () => {
    const { errors } = await check(CreateBranchDto, {
      name: 'Main',
      district: 'x'.repeat(151),
      postalCode: 'y'.repeat(21),
      countryCode: 'SAU',
    });
    expect(props(errors)).toEqual(
      expect.arrayContaining(['district', 'postalCode', 'countryCode']),
    );
  });
});
