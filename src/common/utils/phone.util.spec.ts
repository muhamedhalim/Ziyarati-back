import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import {
  PHONE_PATTERN,
  phoneDigits,
  phoneMatchDigits,
  phoneSearchDigits,
  toE164,
} from './phone.util';
import { CreateCustomerDto } from '../../modules/crm/dto/create-customer.dto';
import { UpdateCustomerDto } from '../../modules/crm/dto/update-customer.dto';
import { CreateStaffWithNewUserDto } from '../../modules/staff/dto/create-staff-with-new-user.dto';
import { ConfirmBookingDto } from '../../modules/public-booking/dto/public-booking.dto';

/** CRM-PHONE-01 — the formats real records already use pass; non-numbers do not. */
const ACCEPTED = [
  '0500000000', // national, Saudi front desk
  '+966500000000', // E.164
  '+966 50 000 0000',
  '00966500000000',
  '966500000000', // WhatsApp id: digits only
  '050-000-0000',
  '(050) 000.0000',
  '+44 20 7946 0958',
  '1234567', // 7 digits — short national numbers exist
];
const REFUSED = [
  'not-a-phone',
  'abc0500000000',
  '05000000xx',
  '123456', // too few digits
  '1234567890123456', // 16 digits — above E.164's 15
  '+',
  '50+0000000',
  '',
  '   ',
  '<script>alert(1)</script>',
];

describe('PHONE_PATTERN (CRM-PHONE-01)', () => {
  it.each(ACCEPTED)('accepts %p', (phone) => {
    expect(PHONE_PATTERN.test(phone)).toBe(true);
  });

  it.each(REFUSED)('refuses %p', (phone) => {
    expect(PHONE_PATTERN.test(phone)).toBe(false);
  });

  it('reduces any spelling of a number to its digits for comparison', () => {
    expect(phoneDigits('+966 (50) 000-0000')).toBe('966500000000');
    expect(phoneDigits(null)).toBe('');
  });
});

describe('the rule is enforced on every person-phone the API accepts', () => {
  const phoneErrors = async (
    cls: new () => object,
    body: Record<string, unknown>,
  ) => {
    const errors = await validate(plainToInstance(cls, body));
    return errors.filter((e) => e.property === 'phone');
  };

  it('patient create (staff "Add patient" and Excel import) and patient edit', async () => {
    expect(
      await phoneErrors(CreateCustomerDto, { phone: 'not-a-phone' }),
    ).toHaveLength(1);
    expect(
      await phoneErrors(CreateCustomerDto, { phone: '+966 50 000 0000' }),
    ).toHaveLength(0);
    expect(
      await phoneErrors(UpdateCustomerDto, { phone: 'not-a-phone' }),
    ).toHaveLength(1);
    // Partial update: leaving the phone out is still fine.
    expect(await phoneErrors(UpdateCustomerDto, {})).toHaveLength(0);
  });

  it('staff provisioning (phone optional, but a number when given)', async () => {
    expect(
      await phoneErrors(CreateStaffWithNewUserDto, { phone: 'call me' }),
    ).toHaveLength(1);
    expect(await phoneErrors(CreateStaffWithNewUserDto, {})).toHaveLength(0);
  });

  it('public booking confirmation', async () => {
    expect(
      await phoneErrors(ConfirmBookingDto, { phone: 'abcd' }),
    ).toHaveLength(1);
    expect(
      await phoneErrors(ConfirmBookingDto, { phone: '0500000000' }),
    ).toHaveLength(0);
  });
});

describe('phoneSearchDigits', () => {
  it.each([
    ['0501234567', '501234567'],
    ['050 123', '50123'],
    ['+966 50 123 4567', '966501234567'],
    ['00966501234567', '966501234567'],
    ['966501', '966501'],
  ])('%s → %s (a substring of the stored E.164 digits)', (term, digits) => {
    expect(phoneSearchDigits(term)).toBe(digits);
    expect('966501234567'.includes(digits!)).toBe(true);
  });

  it.each(['sara', '05a1', '05', '0', '', 'x 050'])('%s is not a phone search', (term) => {
    expect(phoneSearchDigits(term)).toBeNull();
  });
});

describe('phoneMatchDigits (spec 022, T025)', () => {
  it('returns every stored spelling of a Saudi number', () => {
    expect(phoneMatchDigits('+966501234567').sort()).toEqual(
      ['00966501234567', '0501234567', '501234567', '966501234567'].sort(),
    );
  });

  it.each([
    '0501234567',
    '+966 50 123 4567',
    '00966501234567',
    '966501234567',
    '050-123-4567',
  ])('covers the digits of the stored spelling %s', (stored) => {
    expect(phoneMatchDigits('+966501234567')).toContain(phoneDigits(stored));
  });

  it('every variant is the same number (never links a different one)', () => {
    for (const e164 of ['+966501234567', '+201012345678', '+971501234567']) {
      for (const v of phoneMatchDigits(e164)) {
        const asTyped = v.startsWith('00')
          ? v
          : v.length > 10 && !v.startsWith('0')
            ? `+${v}`
            : v;
        expect(toE164(asTyped)).toBe(e164);
      }
    }
  });

  it('gives only international spellings for other countries', () => {
    expect(phoneMatchDigits('+201012345678').sort()).toEqual(
      ['00201012345678', '201012345678'].sort(),
    );
  });

  it.each(['', '0501234567', 'abc', '+96650'])(
    'returns [] for non-E.164 input %p',
    (raw) => {
      expect(phoneMatchDigits(raw)).toEqual([]);
    },
  );
});
