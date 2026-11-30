import { HttpStatus } from '@nestjs/common';

import { AppError, ErrorCode } from '../../common/errors';
import { PatientActionPurpose } from '../../entities/enums';
import { PatientActionController } from './patient-action.controller';

/**
 * When a patient's reschedule confirmation loses a race, the refreshed slots
 * are for "today … +14 days" on the CLINIC's calendar. Between 00:00 and 03:00
 * Riyadh time the UTC date is still yesterday, which used to start the window
 * a day early and offer slots that had already passed.
 */
function build(appointment: Record<string, unknown>) {
  const getAvailability = jest.fn().mockResolvedValue({ slots: [{ startAt: 'x' }] });
  const rescheduleViaLink = jest.fn().mockRejectedValue(
    new AppError(ErrorCode.CONFLICT, { message: 'slot taken', status: HttpStatus.CONFLICT }),
  );
  const links = {
    resolve: jest.fn().mockResolvedValue({
      purpose: PatientActionPurpose.RESCHEDULE,
      tenant: { id: 'tenant-1' },
      appointment,
    }),
  };
  const controller = new PatientActionController(
    links as never,
    {} as never,
    { getAvailability, rescheduleViaLink } as never,
  );
  return { controller, getAvailability };
}

describe('patient reschedule — conflict refresh window is the clinic calendar', () => {
  afterEach(() => jest.useRealTimers());

  it('at 01:30 Riyadh (22:30Z the day before) the window starts on the Riyadh date', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-30T22:30:00.000Z'));
    const { controller, getAvailability } = build({ branch: { timezone: 'Asia/Riyadh' } });

    await expect(
      controller.confirmReschedule('tok', { startAt: '2026-12-02T10:00' } as never),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });

    const [, , from, to] = getAvailability.mock.calls[0];
    expect(from).toBe('2026-12-01'); // not 2026-11-30 (UTC "today")
    expect(to).toBe('2026-12-15');
  });

  it('legacy appointment without any stored zone still uses Riyadh, not UTC', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-30T22:30:00.000Z'));
    const { controller, getAvailability } = build({ branch: null, booked_timezone: null });

    await expect(
      controller.confirmReschedule('tok', { startAt: '2026-12-02T10:00' } as never),
    ).rejects.toBeInstanceOf(AppError);

    expect(getAvailability.mock.calls[0][2]).toBe('2026-12-01');
  });

  it('a clinic in another zone gets its own calendar day', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-30T22:30:00.000Z'));
    const { controller, getAvailability } = build({
      branch: { timezone: 'America/New_York' },
    });

    await expect(
      controller.confirmReschedule('tok', { startAt: '2026-12-02T10:00' } as never),
    ).rejects.toBeInstanceOf(AppError);

    // 17:30 on 30 Nov in New York.
    expect(getAvailability.mock.calls[0][2]).toBe('2026-11-30');
  });

  it('re-throws the conflict with the refreshed slots in the public context', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-30T22:30:00.000Z'));
    const { controller } = build({ branch: { timezone: 'Asia/Riyadh' } });
    await expect(
      controller.confirmReschedule('tok', { startAt: '2026-12-02T10:00' } as never),
    ).rejects.toMatchObject({ publicContext: { slots: [{ startAt: 'x' }] } });
  });
});
