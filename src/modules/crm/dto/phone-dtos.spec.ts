import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RegisterOwnerDto } from '../../auth/dto/register-owner.dto';
import { ConfirmBookingDto } from '../../public-booking/dto/public-booking.dto';
import { CreateTenantDto } from '../../tenant/dto/create-tenant.dto';
import { CreateCustomerDto } from './create-customer.dto';

const owner = {
  email: 'o@clinic.com',
  password: 'Str0ng!Passw0rd#1',
  fullName: 'Owner',
  clinicName: 'Clinic',
  slug: 'clinic',
  commercialRegistrationNumber: '1234567890',
};
const tenant = {
  name: 'Clinic',
  slug: 'clinic',
  contactEmail: 'a@b.co',
  commercialRegistrationNumber: '1234567890',
};

async function run(cls: any, body: object, prop: string) {
  const inst: any = plainToInstance(cls, body);
  const errors = await validate(inst);
  return { value: inst[prop], bad: errors.some((e) => e.property === prop) };
}

describe('required phone (CreateCustomerDto)', () => {
  const f = (phone: unknown) => run(CreateCustomerDto, { phone }, 'phone');

  it('normalises every accepted spelling to E.164', async () => {
    for (const p of ['+966512345678', '0512345678', '512345678', '+966 51 234 5678', '00966512345678']) {
      expect(await f(p)).toEqual({ value: '+966512345678', bad: false });
    }
  });
  it('keeps other countries', async () => {
    expect(await f('+201012345678')).toEqual({ value: '+201012345678', bad: false });
  });
  it.each(['51234567', '5123456789', 'abc123456', '+966-ABC-5678', '', '123', 512345678, undefined])(
    'rejects %p',
    async (p) => {
      expect((await f(p)).bad).toBe(true);
    },
  );
});

describe('public booking phone', () => {
  const f = (phone: unknown) =>
    run(ConfirmBookingDto, { phone, fullName: 'A' }, 'phone');
  it('normalises and rejects with the E.164 length ceiling (16)', async () => {
    expect(await f('0512345678')).toEqual({ value: '+966512345678', bad: false });
    expect((await f('+9665123456789')).bad).toBe(true);
    expect((await f('x'.repeat(30))).bad).toBe(true);
  });
});

describe.each([
  ['RegisterOwnerDto', RegisterOwnerDto, owner, 'phone'],
  ['CreateTenantDto', CreateTenantDto, tenant, 'contactPhone'],
] as const)('optional phone: %s', (_n, cls, base, prop) => {
  const f = (v: unknown) => run(cls, { ...base, [prop]: v }, prop);
  it('absent, null and blank are allowed (blank = clear the field)', async () => {
    expect((await run(cls, base, prop)).bad).toBe(false);
    expect((await f('')).bad).toBe(false);
    expect((await f(null)).bad).toBe(false);
  });
  it('a provided value must be valid and is normalised', async () => {
    expect(await f('0512345678')).toEqual({ value: '+966512345678', bad: false });
    expect((await f('51234567')).bad).toBe(true);
    expect((await f('abc')).bad).toBe(true);
  });
});
