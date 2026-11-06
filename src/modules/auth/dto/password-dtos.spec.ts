import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ChangePasswordDto } from './change-password.dto';
import { LoginDto } from './login.dto';
import { RegisterOwnerDto } from './register-owner.dto';
import { RegisterPatientDto } from './register-patient.dto';
import { RegisterUserDto } from './register-user.dto';
import { ResetPasswordDto } from './reset-password.dto';

const GOOD = 'Str0ng!Passw0rd#1';
const hasPwdError = async (cls: any, field: string, value: unknown, extra = {}) => {
  const errs = await validate(plainToInstance(cls, { ...extra, [field]: value }));
  return errs.some((e) => e.property === field);
};

describe('new-password DTOs enforce the 12-char complexity policy', () => {
  const cases: Array<[string, any, string, object]> = [
    ['ResetPasswordDto', ResetPasswordDto, 'newPassword', { token: 't' }],
    ['ChangePasswordDto', ChangePasswordDto, 'newPassword', { currentPassword: 'old' }],
    ['RegisterOwnerDto', RegisterOwnerDto, 'password', {}],
    ['RegisterUserDto', RegisterUserDto, 'password', {}],
    ['RegisterPatientDto', RegisterPatientDto, 'password', {}],
  ];

  describe.each(cases)('%s', (_n, cls, field, extra) => {
    it.each([
      ['empty', ''],
      ['8 chars (old minimum)', 'Abcd123!'],
      ['11 chars', 'Abcdef1!ghi'],
      ['no uppercase', 'abcdefgh1234!'],
      ['no lowercase', 'ABCDEFGH1234!'],
      ['no number', 'Abcdefgh!!!!!'],
      ['no special', 'Abcdefgh12345'],
      ['has space', 'Abcdefg 1234!'],
      ['over 72 bytes', 'Aa1!' + 'ع'.repeat(36)],
    ])('rejects %s', async (_c, pw) => {
      expect(await hasPwdError(cls, field, pw, extra)).toBe(true);
    });

    it('accepts a valid password', async () => {
      expect(await hasPwdError(cls, field, GOOD, extra)).toBe(false);
    });
  });
});

describe('login stays compatible with legacy passwords', () => {
  it.each(['pw', 'admin123', 'short', '12345678'])('accepts %s', async (pw) => {
    const errs = await validate(plainToInstance(LoginDto, { email: 'a@b.co', password: pw }));
    expect(errs.some((e) => e.property === 'password')).toBe(false);
  });
  it('still requires a non-empty password', async () => {
    const errs = await validate(plainToInstance(LoginDto, { email: 'a@b.co', password: undefined }));
    expect(errs.some((e) => e.property === 'password')).toBe(true);
  });
});

describe('change-password: current password is presence-only', () => {
  it('accepts a legacy current password', async () => {
    expect(await hasPwdError(ChangePasswordDto, 'currentPassword', 'admin123', { newPassword: GOOD })).toBe(false);
  });
});
