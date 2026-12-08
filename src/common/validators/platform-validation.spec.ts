import { BadRequestException } from '@nestjs/common';
import { GlobalValidationPipe } from '../pipes/global-validation.pipe';
import { toAsciiDigits } from './digits';
import { isValidPostalCode } from './postal-code';
import { CreateBranchDto } from '../../modules/tenant/dto/create-branch.dto';
import { UpdateBranchDto } from '../../modules/tenant/dto/update-branch.dto';
import { CreateCustomerDto } from '../../modules/crm/dto/create-customer.dto';
import { CreateCommissionDto } from '../../modules/staff/dto/create-commission.dto';
import { UpdateStaffDto } from '../../modules/staff/dto/update-staff.dto';
import { CreateServiceDto } from '../../modules/services/dto/create-service.dto';
import { CreatePaymentLinkDto } from '../../modules/payments/dto/create-payment-link.dto';
import { SetSalesTargetDto } from '../../modules/platform-sales/dto/set-sales-target.dto';

/**
 * Drives each DTO through the SAME pipe the API installs (whitelist,
 * forbidNonWhitelisted, transform, implicit conversion), i.e. what a direct
 * Postman/curl request hits.
 */
const pipe = new GlobalValidationPipe();
const run = (type: new () => object, body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: type });
const rejects = async (type: new () => object, body: unknown): Promise<string> => {
  try {
    await run(type, body);
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    return JSON.stringify((e as BadRequestException).getResponse());
  }
  throw new Error(`expected 400 for ${JSON.stringify(body)}`);
};

const BRANCH = { name: 'Main' };

/** Every rejection below is only meaningful if the unmutated body passes. */
describe('baseline bodies are valid (so each rejection is caused by the field under test)', () => {
  it.each<[string, new () => object, object]>([
    ['branch', CreateBranchDto, { name: 'Main' }],
    ['customer', CreateCustomerDto, { full_name: 'Sara', phone: '0501234567' }],
    ['commission', CreateCommissionDto, { commissionType: 'PERCENT', commissionValue: 10 }],
    ['service', CreateServiceDto, { name: 'X', durationMinutes: 30 }],
    ['payment link', CreatePaymentLinkDto, { amount: 10 }],
    ['sales target', SetSalesTargetDto, { targetValue: 10, commissionBasePct: 5, commissionBonusPct: 2 }],
  ])('%s', async (_n, type, body) => {
    await expect(run(type, body)).resolves.toBeDefined();
  });
});

describe('toAsciiDigits', () => {
  it('maps Arabic-Indic and Persian digits, leaves the rest', () => {
    expect(toAsciiDigits('١٢٣٤٥')).toBe('12345');
    expect(toAsciiDigits('۱۲۳۴۵')).toBe('12345');
    expect(toAsciiDigits('00123abc')).toBe('00123abc');
  });
});

describe('isValidPostalCode (country-aware)', () => {
  it.each([
    ['12211', 'SA', true],
    ['00123', 'SA', true],
    ['1221', 'SA', false],
    ['122111', 'SA', false],
    ['1221a', 'SA', false],
    ['12 211', 'SA', false],
    ['12211', undefined, true], // defaults to SA
    ['123456', undefined, false],
    ['SW1A 1AA', 'GB', true],
    ['12345-6789', 'US', true],
    ['K1A 0B1', 'CA', true],
    ['1234', 'BH', true],
    ['AB-1234', 'ZZ', true], // fallback: not a Saudi rule imposed on others
    ['AB', 'ZZ', false],
    ['', 'SA', false],
  ])('%s / %s -> %s', (code, country, ok) => {
    expect(isValidPostalCode(code, country as string | undefined)).toBe(ok);
  });
});

describe('CreateBranchDto postal code (direct API call)', () => {
  it('accepts exactly 5 digits for Saudi Arabia', async () => {
    const out = (await run(CreateBranchDto, {
      ...BRANCH,
      postalCode: '12211',
      countryCode: 'sa',
    })) as CreateBranchDto;
    expect(out.postalCode).toBe('12211');
  });

  it('converts Arabic-Indic digits before validating', async () => {
    const out = (await run(CreateBranchDto, {
      ...BRANCH,
      postalCode: '١٢٢١١',
      countryCode: 'SA',
    })) as CreateBranchDto;
    expect(out.postalCode).toBe('12211');
  });

  it.each(['1221', '122111', '1221a', '12-211', '12211 ', '١٢٢١'])(
    'rejects %p for SA',
    async (postalCode) => {
      if (postalCode === '12211 ') {
        // trailing space is trimmed, not a reason to reject
        await expect(
          run(CreateBranchDto, { ...BRANCH, postalCode, countryCode: 'SA' }),
        ).resolves.toBeDefined();
        return;
      }
      await rejects(CreateBranchDto, { ...BRANCH, postalCode, countryCode: 'SA' });
    },
  );

  it('defaults to the Saudi rule when no country is sent', async () => {
    await rejects(CreateBranchDto, { ...BRANCH, postalCode: '123456' });
  });

  it('applies the destination country rule, not the Saudi one', async () => {
    await expect(
      run(CreateBranchDto, { ...BRANCH, postalCode: 'SW1A 1AA', countryCode: 'GB' }),
    ).resolves.toBeDefined();
    await rejects(CreateBranchDto, { ...BRANCH, postalCode: 'SW1A 1AA', countryCode: 'SA' });
  });

  it('clears with null or blank', async () => {
    const out = (await run(CreateBranchDto, { ...BRANCH, postalCode: '  ' })) as CreateBranchDto;
    expect(out.postalCode).toBeNull();
  });

  it('rejects objects/numbers as postal codes', async () => {
    await rejects(CreateBranchDto, { ...BRANCH, postalCode: { a: 1 } });
    await rejects(CreateBranchDto, { ...BRANCH, postalCode: 12211 });
  });

  it('applies to update the same way as to create', async () => {
    await rejects(UpdateBranchDto, { postalCode: '1234', countryCode: 'SA' });
    await expect(
      run(UpdateBranchDto, { postalCode: '12345', countryCode: 'SA' }),
    ).resolves.toBeDefined();
  });

  it('rejects unknown properties (forbidNonWhitelisted)', async () => {
    await rejects(CreateBranchDto, { ...BRANCH, isAdmin: true });
  });

  it('keeps the branch phone strict (too long / letters / wrong country length)', async () => {
    await rejects(CreateBranchDto, { ...BRANCH, phone: '+9665012345678901' });
    await rejects(CreateBranchDto, { ...BRANCH, phone: '05012abc78' });
    await rejects(CreateBranchDto, { ...BRANCH, phone: '+96650123' });
    const ok = (await run(CreateBranchDto, { ...BRANCH, phone: '0501234567' })) as CreateBranchDto;
    expect(ok.phone).toBe('+966501234567');
  });
});

describe('national ID', () => {
  const customer = { full_name: 'Sara', phone: '0501234567' };

  it('accepts exactly 10 digits and preserves leading zeros as a string', async () => {
    const out = (await run(CreateCustomerDto, {
      ...customer,
      national_id: '0123456789',
    })) as CreateCustomerDto;
    expect(out.national_id).toBe('0123456789');
  });

  it('normalises Arabic-Indic digits', async () => {
    const out = (await run(CreateCustomerDto, {
      ...customer,
      national_id: '١٢٣٤٥٦٧٨٩٠',
    })) as CreateCustomerDto;
    expect(out.national_id).toBe('1234567890');
  });

  it.each(['123456789', '12345678901', '12345abcde', '1234-56789', '1234 567890', '', '1e10000000'])(
    'rejects %p on customers',
    async (national_id) => {
      await rejects(CreateCustomerDto, { ...customer, national_id });
    },
  );

  it('rejects a number (not a string) so leading zeros cannot be lost', async () => {
    await rejects(CreateCustomerDto, { ...customer, national_id: 1234567890 });
  });

  it('staff update: DTO rejects shapes valid for NO document type; the service then pairs type+number', async () => {
    await rejects(UpdateStaffDto, { nationalId: '1234' }); // too short for any type
    await rejects(UpdateStaffDto, { nationalId: '12345-6789' }); // symbol
    await rejects(UpdateStaffDto, { nationalId: '12345 67890' }); // inner space
    // passport-shaped values pass the DTO; see identity-document.spec for the type+number rules
    await expect(run(UpdateStaffDto, { nationalId: '1012345678' })).resolves.toBeDefined();
    await expect(run(UpdateStaffDto, { nationalId: null })).resolves.toBeDefined();
    await expect(run(UpdateStaffDto, { nationalId: '' })).resolves.toBeDefined();
  });
});

describe('numeric bounds', () => {
  it('rejects money above the numeric(14,2) column', async () => {
    await rejects(CreatePaymentLinkDto, { amount: 1e15 });
    await rejects(CreateServiceDto, { name: 'X', durationMinutes: 30, basePrice: 1e15 });
  });

  it.each([-1, 0, 1.005, Infinity, NaN, '12abc', null])('rejects payment amount %p', async (amount) => {
    await rejects(CreatePaymentLinkDto, { amount });
  });

  it('caps service duration to one day and requires an integer', async () => {
    await rejects(CreateServiceDto, { name: 'X', durationMinutes: 1441 });
    await rejects(CreateServiceDto, { name: 'X', durationMinutes: 30.5 });
    await rejects(CreateServiceDto, { name: 'X', durationMinutes: -5 });
    await expect(run(CreateServiceDto, { name: 'X', durationMinutes: 1440 })).resolves.toBeDefined();
  });

  it('percent commission stays within 0-100; FIXED may exceed 100', async () => {
    await rejects(CreateCommissionDto, { commissionType: 'PERCENT', commissionValue: 101 });
    await rejects(CreateCommissionDto, { commissionType: 'PERCENT', commissionValue: -1 });
    await expect(
      run(CreateCommissionDto, { commissionType: 'PERCENT', commissionValue: 100 }),
    ).resolves.toBeDefined();
    await expect(
      run(CreateCommissionDto, { commissionType: 'FIXED', commissionValue: 500 }),
    ).resolves.toBeDefined();
    await rejects(CreateCommissionDto, { commissionType: 'FIXED', commissionValue: 1e15 });
  });

  it('bounds sales-target commission fields and refuses the removed threshold', async () => {
    const ok = { targetValue: 10, commissionBasePct: 5, commissionBonusPct: 2 };
    await rejects(SetSalesTargetDto, { ...ok, commissionBasePct: 101 });
    await rejects(SetSalesTargetDto, { ...ok, commissionBonusPct: -1 });
    await rejects(SetSalesTargetDto, { ...ok, targetValue: 1e15 });
    await rejects(SetSalesTargetDto, { ...ok, bonusThresholdPct: 100 });
  });
});
