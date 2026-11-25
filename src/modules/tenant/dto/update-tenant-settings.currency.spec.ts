import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { UpdateTenantSettingsDto } from './update-tenant-settings.dto';

const check = async (currency: unknown) => {
  const dto = plainToInstance(UpdateTenantSettingsDto, { currency });
  const errors = await validate(dto);
  return { dto, errors: errors.filter((e) => e.property === 'currency') };
};

describe('UpdateTenantSettingsDto.currency', () => {
  it.each([
    ['SAR', 'SAR'],
    [' aed ', 'AED'],
    ['usd', 'USD'],
  ])('accepts %j and stores %s', async (input, stored) => {
    const { dto, errors } = await check(input);
    expect(errors).toHaveLength(0);
    expect(dto.currency).toBe(stored);
  });

  // Regression: up to 10 characters used to be accepted, then failed the booking
  // INSERT into appointments.currency varchar(3) (SQLSTATE 22001 → 500).
  it.each(['Saudi Riyal', 'SARX', 'SA', 'S4R', '', 'ريال', 123])(
    'rejects %j',
    async (input) => {
      const { errors } = await check(input);
      expect(errors.length).toBeGreaterThan(0);
    },
  );

  it('is optional', async () => {
    const dto = plainToInstance(UpdateTenantSettingsDto, {});
    expect(
      (await validate(dto)).filter((e) => e.property === 'currency'),
    ).toHaveLength(0);
  });
});
