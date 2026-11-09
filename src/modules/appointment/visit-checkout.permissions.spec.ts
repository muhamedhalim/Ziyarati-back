import 'reflect-metadata';
import { PERMISSIONS_KEY } from '../auth/decorators/permissions.decorator';
import { PERMISSION, ROLE, ROLE_PERMISSIONS } from '../../rbac/rbac.constants';
import { VisitCheckoutController } from './visit-checkout.controller';

/**
 * Invoicing / collecting is a RECEPTION right. A doctor concludes the
 * consultation clinically and must not be able to invoice or take money:
 * every checkout route is gated by `appointments.payment.collect`, which the
 * doctor role does not hold.
 */
describe('VisitCheckoutController permissions', () => {
  const proto = VisitCheckoutController.prototype as unknown as Record<
    string,
    unknown
  >;
  const routes = Object.getOwnPropertyNames(proto).filter(
    (n) => n !== 'constructor' && typeof proto[n] === 'function',
  );

  it('has routes', () => {
    expect(routes.length).toBeGreaterThan(0);
  });

  it.each(routes)('%s requires appointments.payment.collect', (name) => {
    expect(
      Reflect.getMetadata(PERMISSIONS_KEY, proto[name] as object),
    ).toEqual([PERMISSION.APPOINTMENTS_PAYMENT_COLLECT]);
  });

  it('the doctor and nurse roles do NOT hold appointments.payment.collect', () => {
    expect(ROLE_PERMISSIONS[ROLE.DOCTOR]).not.toContain(
      PERMISSION.APPOINTMENTS_PAYMENT_COLLECT,
    );
    expect(ROLE_PERMISSIONS[ROLE.NURSE]).not.toContain(
      PERMISSION.APPOINTMENTS_PAYMENT_COLLECT,
    );
  });

  it('reception DOES hold it', () => {
    expect(ROLE_PERMISSIONS[ROLE.RECEPTIONIST]).toContain(
      PERMISSION.APPOINTMENTS_PAYMENT_COLLECT,
    );
  });
});
