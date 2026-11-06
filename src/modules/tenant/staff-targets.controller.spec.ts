import { Reflector } from '@nestjs/core';
import { ExecutionContext } from '@nestjs/common';

import { StaffTargetsController } from './staff-targets.controller';
import { StaffTargetsService } from './staff-targets.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PERMISSIONS_KEY } from '../auth/decorators/permissions.decorator';
import { PERMISSION, ROLE } from '../../rbac/rbac.constants';
import { ErrorCode } from '../../common/errors';
import { StaffTargetPeriod } from '../../entities/Staff/StaffTarget';

/**
 * The authorization boundary of the staff-goal endpoints, exercised with the
 * REAL RolesGuard + the REAL decorator metadata on the REAL handlers: a staff
 * member (doctor/receptionist/…) can never create, change, delete or list
 * goals — hiding buttons is not what protects them.
 */
const ctx = (
  handler: (...args: never[]) => unknown,
  user: { roles: string[] } | undefined,
) =>
  ({
    getHandler: () => handler,
    getClass: () => StaffTargetsController,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  }) as unknown as ExecutionContext;

describe('StaffTargetsController authorization', () => {
  const guard = new RolesGuard(new Reflector());
  const proto = StaffTargetsController.prototype;
  const ownerOnly = [proto.list, proto.upsert, proto.remove];

  it.each(ownerOnly.map((h) => [h.name, h] as const))(
    '%s: owner passes',
    (_n, h) => {
      expect(guard.canActivate(ctx(h, { roles: [ROLE.OWNER] }))).toBe(true);
    },
  );

  it.each(
    ownerOnly.flatMap((h) =>
      ['doctor', 'manager', 'receptionist', 'nurse'].map(
        (r) => [h.name, r, h] as const,
      ),
    ),
  )('%s: %s is denied', (_n, role, h) => {
    try {
      guard.canActivate(ctx(h, { roles: [role] }));
      throw new Error('expected denial');
    } catch (e) {
      expect((e as { code?: string }).code).toBe(ErrorCode.PERMISSION_DENIED);
    }
  });

  it('unauthenticated is denied', () => {
    expect(() => guard.canActivate(ctx(proto.upsert, undefined))).toThrow();
  });

  it('the self-service route is gated by staff.read_own and takes no staff id', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.mine)).toEqual([
      PERMISSION.STAFF_READ_OWN,
    ]);
  });

  it('self-service derives the staff profile from the token user, never from input', async () => {
    const service = { listOwn: jest.fn().mockResolvedValue({}) };
    const ctrl = new StaffTargetsController(
      service as unknown as StaffTargetsService,
      { requireTenantId: () => 'tenant-1' } as never,
    );
    // A malicious `staffId` in the query must not reach the own-lookup.
    const q = {
      periodType: StaffTargetPeriod.DAILY,
      staffId: 'someone-else',
    };
    await ctrl.mine(q, { id: 'user-1' } as never);
    expect(service.listOwn).toHaveBeenCalledWith('tenant-1', 'user-1', q);
    const args = service.listOwn.mock.calls[0];
    expect(args[1]).toBe('user-1'); // identity comes from the principal
  });
});
