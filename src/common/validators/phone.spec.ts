import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { isValidE164, toE164 } from '../utils/phone.util';
import { ValidPhone } from './phone';

class Dto {
  @ValidPhone()
  phone!: string;
}

async function run(phone: unknown) {
  const d = plainToInstance(Dto, { phone });
  return { d, errors: await validate(d) };
}

describe('toE164', () => {
  it.each([
    ['512345678', '+966512345678'],
    ['0512345678', '+966512345678'],
    ['+966 51 234 5678', '+966512345678'],
    ['00966512345678', '+966512345678'],
    ['966512345678', '+966512345678'],
    ['+201012345678', '+201012345678'],
    ['+44 20 7946 0958', '+442079460958'],
  ])('%s -> %s', (raw, e164) => {
    expect(toE164(raw)).toBe(e164);
  });

  it('uses the supplied default country for national numbers', () => {
    expect(toE164('01012345678', 'EG')).toBe('+201012345678');
  });

  it.each([
    '51234567', // Saudi 8 digits
    '5123456789', // Saudi 10 digits
    '0101234567', // Egypt 10 with trunk
    'abc123456',
    '+966-ABC-0000',
    '',
    '123',
    '50+0000000',
  ])('rejects %p', (raw) => {
    expect(toE164(raw)).toBeNull();
    expect(toE164(raw, 'EG')).toBeNull();
  });

  it('rejects Egyptian numbers with wrong digit counts', () => {
    expect(toE164('0101234567', 'EG')).toBeNull();
    expect(toE164('010123456789', 'EG')).toBeNull();
  });

  it('rejects non-strings', () => {
    expect(toE164(512345678)).toBeNull();
    expect(toE164(null)).toBeNull();
  });
});

describe('isValidE164', () => {
  it('accepts canonical numbers only', () => {
    expect(isValidE164('+966512345678')).toBe(true);
    expect(isValidE164('+201012345678')).toBe(true);
    expect(isValidE164('0512345678')).toBe(false);
    expect(isValidE164('+966 512345678')).toBe(false);
    expect(isValidE164('+9665123456789')).toBe(false);
    expect(isValidE164('+999123456789')).toBe(false);
  });
});

describe('@ValidPhone (normalise then validate)', () => {
  it('normalises legacy spellings to E.164', async () => {
    const { d, errors } = await run('0512345678');
    expect(errors).toHaveLength(0);
    expect(d.phone).toBe('+966512345678');
  });

  it('rejects invalid values without altering them', async () => {
    const { d, errors } = await run('51234567');
    expect(errors).toHaveLength(1);
    expect(d.phone).toBe('51234567');
  });

  it('rejects letters and non-strings', async () => {
    expect((await run('abc123456')).errors).toHaveLength(1);
    expect((await run(512345678)).errors).toHaveLength(1);
  });
});
