import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateCustomerDto } from './create-customer.dto';
import { UpdateCustomerDto } from './update-customer.dto';
import { CreateClinicCustomerDto } from './create-clinic-customer.dto';
import { CustomerController } from '../customer.controller';

async function failing(cls: any, body: object): Promise<Record<string, string[]>> {
  const errors = await validate(plainToInstance(cls, body) as object);
  return Object.fromEntries(errors.map((e) => [e.property, Object.values(e.constraints ?? {})]));
}

describe('CreateCustomerDto national_id', () => {
  const phone = '+966512345678';
  const run = (national_id?: unknown) => failing(CreateCustomerDto, { phone, national_id });

  it('accepts exactly 10 digits', async () => {
    expect(await run('1234567890')).toEqual({});
  });
  it('accepts Arabic-Indic digits and stores them as ASCII (validation-standard 2026-11-07)', async () => {
    expect(await run('١٢٣٤٥٦٧٨٩٠')).toEqual({});
    const dto = plainToInstance(CreateCustomerDto, { phone, national_id: '١٢٣٤٥٦٧٨٩٠' });
    expect(dto.national_id).toBe('1234567890');
  });
  it('is optional when omitted', async () => {
    expect(await run(undefined)).toEqual({});
  });
  it.each(['123456789', '12345678901', 'ABC4567890', '123456789a', '1234-67890', ' 123456789', '١٢٣٤٥٦٧٨٩', ''])(
    'rejects %p with a structured message naming the field',
    async (value) => {
      const errors = await run(value);
      expect(errors.national_id).toBeDefined();
      expect(errors.national_id.join(' ')).toMatch(/^national_id /);
    },
  );
  it('applies to updates too (PartialType), only when provided', async () => {
    expect(await failing(UpdateCustomerDto, {})).toEqual({});
    expect((await failing(UpdateCustomerDto, { national_id: '12345' })).national_id).toBeDefined();
    expect(await failing(UpdateCustomerDto, { national_id: '1234567890' })).toEqual({});
  });
});

describe('CreateCustomerDto phone is validated per country', () => {
  const run = (phone: unknown) => failing(CreateCustomerDto, { phone });

  it('accepts a valid Saudi and a valid Egyptian number', async () => {
    expect(await run('+966512345678')).toEqual({});
    expect(await run('+201012345678')).toEqual({});
  });
  it.each([
    '+9665123456789', // one digit too many for SA
    '+96651234567', // one digit too few for SA
    '+2010123456789', // too long for EG
    '+20101234567', // too short for EG
    '+966512345abc', // invalid characters
    '+1234567890123456', // beyond the E.164 ceiling
  ])('rejects %s', async (phone) => {
    expect((await run(phone)).phone).toBeDefined();
  });
  it('does not require phone uniqueness (shared family numbers pass validation)', async () => {
    const a = await failing(CreateCustomerDto, { phone: '+966512345678', full_name: 'Father' });
    const b = await failing(CreateCustomerDto, { phone: '+966512345678', full_name: 'Son' });
    expect(a).toEqual({});
    expect(b).toEqual({});
  });
});

describe('CreateClinicCustomerDto (POST /crm/customers) requires national_id', () => {
  const phone = '+966512345678';
  const run = (body: object) => failing(CreateClinicCustomerDto, body);

  it('is the body type of the create endpoint', () => {
    expect(
      Reflect.getMetadata('design:paramtypes', CustomerController.prototype, 'create')[0],
    ).toBe(CreateClinicCustomerDto);
  });
  it.each([
    ['omitted', {}],
    ['null', { national_id: null }],
    ['empty', { national_id: '' }],
    ['whitespace', { national_id: '   ' }],
    ['a JSON number', { national_id: 1234567890 }],
    ['nine digits', { national_id: '123456789' }],
    ['letters', { national_id: 'ABC4567890' }],
  ])('rejects %s, naming the field', async (_case, extra) => {
    const errors = await run({ phone, ...extra });
    expect(errors.national_id).toBeDefined();
    expect(errors.national_id.join(' ')).toContain('national_id');
  });
  it('accepts 10 digits, normalising Arabic-Indic digits', async () => {
    expect(await run({ phone, national_id: '0123456789' })).toEqual({});
    expect(
      plainToInstance(CreateClinicCustomerDto, { phone, national_id: '١٢٣٤٥٦٧٨٩٠' }).national_id,
    ).toBe('1234567890');
  });
  it('keeps the rules inherited from CreateCustomerDto', async () => {
    const national_id = '1234567890';
    expect((await run({ national_id })).phone).toBeDefined();
    expect((await run({ national_id, phone, email: 'nope' })).email).toBeDefined();
    expect(
      (await run({ national_id, phone, has_chronic_diseases: true })).chronic_diseases,
    ).toBeDefined();
  });
  it('keeps every inherited field whitelisted', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const body = {
      phone,
      national_id: '1234567890',
      full_name: 'Sara',
      email: 'sara@example.com',
      gender: 'female',
      source: 'walk_in',
      marketing_opt_in: true,
      is_active: true,
      preferred_locale: 'ar',
      has_chronic_diseases: false,
    };
    await expect(
      pipe.transform(body, { type: 'body', metatype: CreateClinicCustomerDto }),
    ).resolves.toMatchObject(body);
  });
  it('leaves the shared DTO (import, integration API) and updates optional', async () => {
    expect(await failing(CreateCustomerDto, { phone })).toEqual({});
    expect(await failing(UpdateCustomerDto, {})).toEqual({});
  });
});
