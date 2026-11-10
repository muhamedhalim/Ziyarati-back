import { Reflector } from '@nestjs/core';

import { ErrorCode } from '../../../common/errors/error-code';
import { ALLOW_PASSWORD_CHANGE_PENDING_KEY } from '../decorators/allow-password-change-pending.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { PasswordChangeGuard } from './password-change.guard';

function ctx(user: unknown, meta: Record<string, boolean> = {}) {
  const handler = () => undefined;
  const reflector = {
    getAllAndOverride: (key: string) => meta[key] === true,
  } as unknown as Reflector;
  const context: any = {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  };
  return { guard: new PasswordChangeGuard(reflector), context };
}

describe('PasswordChangeGuard (T-202)', () => {
  it('lets a normal principal through', () => {
    const { guard, context } = ctx({ id: 'u1' });
    expect(guard.canActivate(context)).toBe(true);
  });

  it('blocks a flagged principal on an ordinary route with a machine-readable marker', () => {
    const { guard, context } = ctx({ id: 'u1', mustChangePassword: true });
    try {
      guard.canActivate(context);
      throw new Error('expected a throw');
    } catch (e: any) {
      expect(e.code).toBe(ErrorCode.FORBIDDEN);
      expect(JSON.stringify(e)).toContain('passwordChangeRequired');
    }
  });

  it('lets a flagged principal reach routes marked AllowPasswordChangePending', () => {
    const { guard, context } = ctx(
      { id: 'u1', mustChangePassword: true },
      { [ALLOW_PASSWORD_CHANGE_PENDING_KEY]: true },
    );
    expect(guard.canActivate(context)).toBe(true);
  });

  it('does not interfere with public routes', () => {
    const { guard, context } = ctx(
      { id: 'u1', mustChangePassword: true },
      { [IS_PUBLIC_KEY]: true },
    );
    expect(guard.canActivate(context)).toBe(true);
  });
});
