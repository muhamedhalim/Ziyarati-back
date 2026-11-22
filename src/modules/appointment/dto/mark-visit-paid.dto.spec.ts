import 'reflect-metadata';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { GlobalValidationPipe } from '../../../common/pipes/global-validation.pipe';
import { AppointmentController } from '../appointment.controller';
import { MarkVisitPaidDto } from './mark-visit-paid.dto';
import { PERMISSION, ROLE_PERMISSIONS, ROLE } from '../../../rbac/rbac.constants';

const pipe = new GlobalValidationPipe();
const run = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: MarkVisitPaidDto });

describe('POST /appointments/:id/mark-paid — contract', () => {
  it('accepts an empty body and the two optional fields', async () => {
    await expect(run({})).resolves.toBeInstanceOf(MarkVisitPaidDto);
    await expect(run({ method: 'card', note: 'POS 1' })).resolves.toMatchObject({ method: 'card' });
  });

  it.each([{ amount: 1 }, { currency: 'USD' }, { total_amount: 5 }, { status: 'PAID' }, { tenantId: 'x' }])(
    'rejects a client-supplied money/identity field %j (400) — the fee is server-side only',
    async (body) => {
      await expect(run(body)).rejects.toMatchObject({ status: 400 });
    },
  );

  it('rejects an unknown payment method and an over-long note', async () => {
    await expect(run({ method: 'bitcoin' })).rejects.toMatchObject({ status: 400 });
    await expect(run({ note: 'x'.repeat(201) })).rejects.toMatchObject({ status: 400 });
  });
});

describe('mark-paid permission', () => {
  it('the route requires appointments.payment.collect (enforced by the guard, not the UI)', () => {
    const perms = Reflect.getMetadata(
      PERMISSIONS_KEY,
      AppointmentController.prototype.markPaid,
    );
    expect(perms).toEqual([PERMISSION.APPOINTMENTS_PAYMENT_COLLECT]);
  });

  it('is granted to owner, manager (spec 018 OD-10) and receptionist only — never doctor, nurse or branch manager', () => {
    const holders = Object.entries(ROLE_PERMISSIONS)
      .filter(([, perms]) => (perms as readonly string[]).includes(PERMISSION.APPOINTMENTS_PAYMENT_COLLECT))
      .map(([role]) => role)
      .sort();
    // (super_admin resolves "everything" dynamically from the catalogue.)
    expect(holders.filter((r) => r !== ROLE.SUPER_ADMIN)).toEqual([ROLE.OWNER, ROLE.MANAGER, ROLE.RECEPTIONIST].sort());
  });
});
