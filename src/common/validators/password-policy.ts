import { randomInt } from 'crypto';
import {
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';

/**
 * The single password policy for NEW passwords (registration, reset / invite
 * set-password, change-password, admin-typed user passwords).
 *
 * It is deliberately NOT applied to login: existing users keep the passwords
 * they already have, and `LoginDto.password` stays presence-only.
 *
 * The frontend mirrors this table in `app/lib/password-policy.ts` so the
 * checklist shown while typing matches what the API enforces. The API stays the
 * authority.
 */
export const PASSWORD_MIN_LENGTH = 12;
/** bcrypt only hashes the first 72 BYTES; anything longer would be truncated silently. */
export const PASSWORD_MAX_BYTES = 72;

export type PasswordRuleId =
  | 'minLength'
  | 'uppercase'
  | 'lowercase'
  | 'digit'
  | 'special'
  | 'noWhitespace'
  | 'maxBytes';

interface PasswordRule {
  id: PasswordRuleId;
  /** Never interpolates the password. */
  message: string;
  test: (password: string) => boolean;
}

export const PASSWORD_RULES: readonly PasswordRule[] = [
  {
    id: 'minLength',
    message: `must be at least ${PASSWORD_MIN_LENGTH} characters`,
    test: (p) => p.length >= PASSWORD_MIN_LENGTH,
  },
  {
    id: 'uppercase',
    message: 'must contain an uppercase letter (A-Z)',
    test: (p) => /[A-Z]/.test(p),
  },
  {
    id: 'lowercase',
    message: 'must contain a lowercase letter (a-z)',
    test: (p) => /[a-z]/.test(p),
  },
  {
    id: 'digit',
    message: 'must contain a number (0-9)',
    test: (p) => /[0-9]/.test(p),
  },
  {
    id: 'special',
    message: 'must contain a special character such as ! @ # $ % ^ & *',
    // ASCII punctuation / symbols only — an Arabic letter is not a "special character".
    test: (p) => /[!-/:-@[-`{-~]/.test(p),
  },
  {
    id: 'noWhitespace',
    message: 'must not contain spaces',
    test: (p) => !/\s/.test(p),
  },
  {
    id: 'maxBytes',
    message: `must be at most ${PASSWORD_MAX_BYTES} bytes`,
    test: (p) => Buffer.byteLength(p, 'utf8') <= PASSWORD_MAX_BYTES,
  },
];

/** Ids of the rules the password breaks (empty array = valid). */
export function failedPasswordRules(password: unknown): PasswordRuleId[] {
  if (typeof password !== 'string') {
    return PASSWORD_RULES.map((r) => r.id);
  }
  return PASSWORD_RULES.filter((r) => !r.test(password)).map((r) => r.id);
}

export function isStrongPassword(password: unknown): boolean {
  return failedPasswordRules(password).length === 0;
}

/**
 * `@IsPolicyPassword()` — apply to NEW-password fields only.
 * (Named to avoid clashing with class-validator's own `IsStrongPassword`.)
 */
export function IsPolicyPassword(options?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isPolicyPassword',
      target: object.constructor,
      propertyName,
      options,
      validator: {
        validate(value: unknown) {
          return isStrongPassword(value);
        },
        defaultMessage(args: ValidationArguments) {
          const failed = failedPasswordRules(args.value);
          const reasons = PASSWORD_RULES.filter((r) => failed.includes(r.id)).map(
            (r) => r.message,
          );
          return `${args.property} ${reasons.join('; ')}`;
        },
      },
    });
  };
}

/**
 * A random password that satisfies the policy, for credentials the system
 * generates and shows once (e.g. a new staff member's temporary password).
 * 16 chars: one of each required class, rest from the full alphabet, shuffled
 * with a CSPRNG.
 */
export function generatePolicyPassword(length = 16): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const special = '!@#$%^&*-_=+?';
  const all = upper + lower + digits + special;
  const pick = (set: string) => set[randomInt(set.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(special)];
  while (chars.length < length) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}
