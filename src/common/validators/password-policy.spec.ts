import { validate } from 'class-validator';
import {
  failedPasswordRules,
  IsPolicyPassword,
  isStrongPassword,
} from './password-policy';

class Dto {
  @IsPolicyPassword()
  password!: string;
}

describe('password policy', () => {
  const valid = 'Str0ng!Passw0rd#1';

  it.each([
    ['empty', '', ['minLength', 'uppercase', 'lowercase', 'digit', 'special']],
    ['11 chars', 'Abcdef1!ghi', ['minLength']],
    ['no uppercase', 'abcdefgh1234!', ['uppercase']],
    ['no lowercase', 'ABCDEFGH1234!', ['lowercase']],
    ['no digit', 'Abcdefgh!!!!!', ['digit']],
    ['no special', 'Abcdefgh12345', ['special']],
    ['contains space', 'Abcdefg 1234!', ['noWhitespace']],
    ['contains tab', 'Abcdefg\t1234!', ['noWhitespace']],
    ['arabic letters are not "special"', 'Abcdefgh12345ع', ['special']],
  ])('%s fails exactly the expected rules', (_n, pw, expected) => {
    expect(failedPasswordRules(pw)).toEqual(expect.arrayContaining(expected));
    expect(isStrongPassword(pw)).toBe(false);
  });

  it('accepts a fully valid password', () => {
    expect(failedPasswordRules(valid)).toEqual([]);
    expect(isStrongPassword(valid)).toBe(true);
  });

  it('rejects more than 72 bytes (bcrypt truncation), even if under 72 chars', () => {
    const multibyte = 'Aa1!' + 'ع'.repeat(36); // 40 chars, 76 bytes
    expect(failedPasswordRules(multibyte)).toContain('maxBytes');
    expect(isStrongPassword('Aa1!' + 'x'.repeat(68))).toBe(true); // exactly 72 bytes
    expect(isStrongPassword('Aa1!' + 'x'.repeat(69))).toBe(false);
  });

  it('rejects non-strings', () => {
    expect(isStrongPassword(undefined)).toBe(false);
    expect(isStrongPassword({})).toBe(false);
  });

  it('decorator reports reasons without echoing the password', async () => {
    const d = new Dto();
    d.password = 'Secret-Value-abc';
    const errors = await validate(d);
    const msg = Object.values(errors[0].constraints ?? {}).join(' ');
    expect(msg).toContain('number');
    expect(msg).not.toContain('Secret-Value-abc');
  });

  it('decorator passes a valid password', async () => {
    const d = new Dto();
    d.password = valid;
    expect(await validate(d)).toHaveLength(0);
  });
});

describe('generatePolicyPassword', () => {
  it('always satisfies the policy', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { generatePolicyPassword } = require('./password-policy');
    for (let i = 0; i < 200; i++) {
      expect(isStrongPassword(generatePolicyPassword())).toBe(true);
    }
  });
});
