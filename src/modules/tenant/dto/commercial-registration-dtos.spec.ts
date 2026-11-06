import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RegisterOwnerDto } from '../../auth/dto/register-owner.dto';
import { CreateTenantDto } from './create-tenant.dto';
import { UpdateTenantDto } from './update-tenant.dto';

const ownerBase = {
  email: 'o@clinic.com',
  password: 'Str0ng!Passw0rd#1',
  fullName: 'Owner',
  clinicName: 'Clinic',
  slug: 'clinic',
};
const tenantBase = { name: 'Clinic', slug: 'clinic', contactEmail: 'a@b.co' };

const crErrors = async (cls: any, body: object) =>
  (await validate(plainToInstance(cls, body))).filter(
    (e) => e.property === 'commercialRegistrationNumber',
  );

const INVALID = [
  '123456789',
  '12345678901',
  '12345abc90',
  '12345-67890',
  '12345 67890',
  ' 1234567890',
  '١٢٣٤٥٦٧٨٩٠',
  'CR-1234',
];

describe('commercialRegistrationNumber on create paths (required, 10 digits)', () => {
  describe.each([
    ['RegisterOwnerDto', RegisterOwnerDto, ownerBase],
    ['CreateTenantDto', CreateTenantDto, tenantBase],
  ] as const)('%s', (_n, cls, base) => {
    it.each(['1234567890', '0123456789'])('accepts %s', async (cr) => {
      expect(await crErrors(cls, { ...base, commercialRegistrationNumber: cr })).toHaveLength(0);
    });
    it.each([...INVALID, ''])('rejects %p', async (cr) => {
      expect(await crErrors(cls, { ...base, commercialRegistrationNumber: cr })).toHaveLength(1);
    });
    it('rejects a missing value and a numeric type', async () => {
      expect(await crErrors(cls, base)).toHaveLength(1);
      expect(await crErrors(cls, { ...base, commercialRegistrationNumber: 1234567890 })).toHaveLength(1);
    });
    it('keeps leading zeros (string stays a string)', () => {
      const d: any = plainToInstance(cls as any, { ...base, commercialRegistrationNumber: "0123456789" });
      expect(d.commercialRegistrationNumber).toBe('0123456789');
    });
  });
});

describe('UpdateTenantDto: legacy values stay saveable', () => {
  it('absent / blank is skipped', async () => {
    expect(await crErrors(UpdateTenantDto, {})).toHaveLength(0);
    expect(await crErrors(UpdateTenantDto, { commercialRegistrationNumber: '' })).toHaveLength(0);
  });
  it('a non-blank value must be 10 digits', async () => {
    expect(await crErrors(UpdateTenantDto, { commercialRegistrationNumber: '1234567890' })).toHaveLength(0);
    for (const bad of INVALID) {
      expect(await crErrors(UpdateTenantDto, { commercialRegistrationNumber: bad })).toHaveLength(1);
    }
  });
});
