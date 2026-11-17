import { AppointmentController } from './appointment.controller';
import { AppointmentSource } from '../../entities/enums';
import { ErrorCode } from '../../common/errors';

/**
 * SEC-03: a signed-in staff member can only book by hand. Channel stamps belong to
 * the bots and the public flow (which call the service directly), and the
 * currency is the clinic's own setting.
 */
describe('AppointmentController.create — dashboard bookings', () => {
  function make() {
    const appointments = { create: jest.fn().mockResolvedValue({ id: 'a1' }) };
    const ctx = { requireTenantId: jest.fn().mockReturnValue('t1') };
    const controller = Object.assign(
      Object.create(AppointmentController.prototype),
      { appointments, ctx },
    ) as AppointmentController;
    return { controller, appointments };
  }

  it.each([AppointmentSource.PUBLIC_AI, AppointmentSource.WHATSAPP_BOT])(
    'refuses a %s stamp',
    (source) => {
      const { controller, appointments } = make();
      expect(() =>
        controller.create({ source } as never, 'u1'),
      ).toThrow(expect.objectContaining({ code: ErrorCode.BAD_REQUEST }));
      expect(appointments.create).not.toHaveBeenCalled();
    },
  );

  it('accepts MANUAL and strips a caller-supplied currency', async () => {
    const { controller, appointments } = make();
    await controller.create(
      { source: AppointmentSource.MANUAL, currency: 'JPY' } as never,
      'u1',
    );
    const dto = appointments.create.mock.calls[0][2];
    expect(dto.source).toBe(AppointmentSource.MANUAL);
    expect(dto.currency).toBeUndefined();
  });
});
