import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';

import { ROLE } from '../../rbac/rbac.constants';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { MfaStepUpGuard } from '../auth/guards/mfa-step-up.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PlatformBillingAdminController } from './platform-billing-admin.controller';
import { PlatformPaidActivationController } from './platform-paid-activation.controller';
import { BillingMode } from './platform-billing.constants';

/**
 * SUB-01 — the shape that keeps the FREE → PAID switch safe, pinned for the unit
 * suite (the behavioural proof is `test/paid-activation.e2e-spec.ts`).
 */
describe('paid activation — authorization shape', () => {
  const proto = PlatformPaidActivationController.prototype as unknown as Record<
    string,
    object
  >;

  it('is super-admin only at class level', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, PlatformPaidActivationController),
    ).toContain(RolesGuard);
    expect(
      Reflect.getMetadata(ROLES_KEY, PlatformPaidActivationController),
    ).toEqual([ROLE.SUPER_ADMIN]);
  });

  it('the read is open to the super admin; the activation needs the MFA step-up', () => {
    expect(Reflect.getMetadata('method', proto.readiness)).toBe(
      RequestMethod.GET,
    );
    expect(
      Reflect.getMetadata(GUARDS_METADATA, proto.readiness) ?? [],
    ).not.toContain(MfaStepUpGuard);
    expect(Reflect.getMetadata('method', proto.activate)).toBe(
      RequestMethod.POST,
    );
    expect(Reflect.getMetadata(GUARDS_METADATA, proto.activate)).toContain(
      MfaStepUpGuard,
    );
  });
});

describe('PUT /platform/billing/mode — first switch to paid', () => {
  function controller(stamp: unknown) {
    const mode = { set: jest.fn().mockResolvedValue({ mode: 'paid' }) };
    const activation = { getStamp: jest.fn().mockResolvedValue(stamp) };
    const c = new PlatformBillingAdminController(
      mode as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      activation as never,
      {} as never,
    );
    return { c, mode };
  }

  it('is refused before the activation has run, and nothing is switched', async () => {
    const { c, mode } = controller(null);
    await expect(c.setMode({ mode: BillingMode.PAID })).rejects.toThrow(
      /paid-activation/,
    );
    expect(mode.set).not.toHaveBeenCalled();
  });

  it('is allowed once the activation has run (rollback and re-entry)', async () => {
    const { c, mode } = controller({ at: '2026-11-12T00:00:00.000Z' });
    await expect(c.setMode({ mode: BillingMode.PAID })).resolves.toEqual({
      mode: 'paid',
    });
    expect(mode.set).toHaveBeenCalledWith(BillingMode.PAID);
  });

  it('switching to free is never blocked', async () => {
    const { c, mode } = controller(null);
    await c.setMode({ mode: BillingMode.FREE });
    expect(mode.set).toHaveBeenCalledWith(BillingMode.FREE);
  });
});
