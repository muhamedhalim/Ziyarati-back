import { SetMetadata } from '@nestjs/common';

export const ALLOW_PASSWORD_CHANGE_PENDING_KEY = 'allowPasswordChangePending';

/**
 * Marks a handler an account with a temporary credential (`mustChangePassword`) may still call:
 * changing the password itself and reading its own identity. Everything else is refused by
 * `PasswordChangeGuard` until the password is replaced (T-202).
 */
export const AllowPasswordChangePending = () =>
  SetMetadata(ALLOW_PASSWORD_CHANGE_PENDING_KEY, true);
