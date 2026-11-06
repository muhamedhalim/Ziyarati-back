import {
  PHONE_BACKFILL_TARGETS,
  classifyLegacyPhone,
  maskPhone,
} from './phone-backfill.util';

describe('classifyLegacyPhone', () => {
  const converted = (raw: string, e164: string) =>
    expect(classifyLegacyPhone(raw)).toEqual({
      outcome: 'converted',
      value: e164,
    });

  it.each([
    ['0512345678', '+966512345678'], // Saudi national with trunk 0
    ['512345678', '+966512345678'], // Saudi national
    ['051 234 5678', '+966512345678'], // separators
    ['(051) 234-5678', '+966512345678'],
    ['+966 51 234 5678', '+966512345678'],
    ['00966512345678', '+966512345678'], // 00 prefix
    ['966512345678', '+966512345678'], // bare WhatsApp id
    ['  +966512345678  ', '+966512345678'], // whitespace
    ['201012345678', '+201012345678'], // bare non-Saudi id keeps its own country
    ['0020 101 234 5678', '+201012345678'],
    ['+971 50 123 4567', '+971501234567'],
  ])('%s -> %s', (raw, e164) => {
    converted(raw, e164);
  });

  it('leaves a canonical E.164 value unchanged', () => {
    expect(classifyLegacyPhone('+966512345678')).toEqual({
      outcome: 'unchanged',
      value: '+966512345678',
    });
  });

  it.each([
    'call front desk',
    'abc123456',
    '12345',
    '+966 5123', // too short for Saudi
    '0000000000',
    '+966512345678 ext 5', // letters
    '+96651234567890123', // too long
    '05123456789', // 11 digits that are not a valid number anywhere
  ])('%s is unparsed (and would be left as is)', (raw) => {
    const r = classifyLegacyPhone(raw);
    expect(r.outcome).toBe('unparsed');
    expect(r.value).toBeUndefined();
  });

  it.each([[null], [undefined], [''], ['   ']])('%p is empty', (raw) => {
    expect(classifyLegacyPhone(raw).outcome).toBe('empty');
  });

  it('is idempotent: converting the output again changes nothing', () => {
    for (const raw of ['0512345678', '966512345678', '00201012345678']) {
      const first = classifyLegacyPhone(raw);
      const second = classifyLegacyPhone(first.value);
      expect(second).toEqual({ outcome: 'unchanged', value: first.value });
    }
  });
});

describe('maskPhone', () => {
  it('never prints a whole number', () => {
    expect(maskPhone('+966512345678')).toBe('+966…78');
    expect(maskPhone('call front desk')).not.toContain('front desk');
    expect(maskPhone('123')).toBe('***');
    expect(maskPhone(null)).toBe('***');
  });
});

describe('PHONE_BACKFILL_TARGETS', () => {
  it('covers every user-entered phone column exactly once', () => {
    const keys = PHONE_BACKFILL_TARGETS.map((t) => `${t.table}.${t.column}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.sort()).toEqual(
      [
        'branches.phone',
        'branches.whatsapp_phone',
        'contact_leads.phone',
        'customer_profiles.emergency_contact_phone',
        'customers.phone',
        'patients.phone',
        'tenants.contact_phone',
        'users.phone',
      ].sort(),
    );
  });
});
