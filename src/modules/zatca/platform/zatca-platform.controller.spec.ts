import 'reflect-metadata';

import { MfaStepUpGuard } from '../../auth/guards/mfa-step-up.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { ZatcaPlatformController } from './zatca-platform.controller';

describe('platform e-invoicing routes', () => {
  const guards = (target: object): unknown[] =>
    Reflect.getMetadata('__guards__', target) ?? [];

  it('are the super admin’s alone', () => {
    expect(guards(ZatcaPlatformController)).toContain(RolesGuard);
    expect(Reflect.getMetadata('roles', ZatcaPlatformController)).toEqual([
      'super_admin',
    ]);
  });

  it('ask for a fresh second factor to switch a clinic', () => {
    expect(guards(ZatcaPlatformController.prototype.setStage)).toContain(
      MfaStepUpGuard,
    );
  });
});
