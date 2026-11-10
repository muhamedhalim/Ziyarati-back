import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { AppError } from '../../../common/errors/app-error';
import { ErrorCode } from '../../../common/errors/error-code';
import { ALLOW_PASSWORD_CHANGE_PENDING_KEY } from '../decorators/allow-password-change-pending.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

/**
 * T-202 / F-16 — server-side gate for temporary credentials. An authenticated principal flagged
 * `mustChangePassword` is refused on every route except those marked
 * `@AllowPasswordChangePending()` (change password, /auth/me). Public routes carry no principal
 * and are untouched. The flag is part of the cached principal, which `users` writes invalidate,
 * so the gate lifts the moment the password is changed.
 */
@Injectable()
export class PasswordChangeGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest<{
      user?: { mustChangePassword?: boolean };
    }>();
    if (!req.user?.mustChangePassword) return true;

    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) {
      return true;
    }
    if (
      this.reflector.getAllAndOverride<boolean>(
        ALLOW_PASSWORD_CHANGE_PENDING_KEY,
        targets,
      )
    ) {
      return true;
    }
    throw new AppError(ErrorCode.FORBIDDEN, {
      message: 'You must change your temporary password before continuing.',
      publicContext: { passwordChangeRequired: true },
    });
  }
}
