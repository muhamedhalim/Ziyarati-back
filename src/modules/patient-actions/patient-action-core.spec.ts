import { HttpStatus } from '@nestjs/common';

import { AppError, ErrorCode } from '../../common/errors';
import { AppointmentActionOrigin } from '../../entities/enums';
import { PatientCancellationService } from './patient-cancellation.service';
import { PatientChangeWindowService } from './patient-change-window.service';
import { PatientRescheduleService } from './patient-reschedule.service';

/**
 * Spec 022 (T051) — the patient-action core shared by the signed-link page and the signed-in
 * portal. The link path is pinned by the existing specs; this pins the portal entry points: the
 * same opt-in, window, delegate and audit, and no link is touched.
 */
describe('patient action core (cancelAsPatient / rescheduleAsPatient)', () => {
  const TENANT = 'clinic-a';
  const appointment = () =>
    ({
      id: 'appt-1',
      status: 'CONFIRMED',
      start_at: new Date(Date.now() + 72 * 3600_000),
      end_at: new Date(Date.now() + 73 * 3600_000),
      branch: { id: 'branch-1', timezone: 'Asia/Riyadh' },
      staff: { id: 'staff-1' },
    }) as never;

  function deps(
    settings: Record<string, unknown> | null = {
      self_cancellation_enabled: true,
      self_reschedule_enabled: true,
      cancellation_hours: 24,
    },
  ) {
    const tenantSettings = { findOne: jest.fn().mockResolvedValue(settings) };
    const appointments = {
      cancel: jest.fn().mockResolvedValue({
        id: 'appt-1',
        start_at: new Date(),
        branch: { id: 'branch-1' },
      }),
      reschedule: jest.fn().mockResolvedValue({
        id: 'appt-1',
        status: 'CONFIRMED',
        start_at: new Date('2030-01-01T07:00:00Z'),
        end_at: new Date('2030-01-01T07:30:00Z'),
        branch: { id: 'branch-1' },
      }),
    };
    const links = { consume: jest.fn(), release: jest.fn() };
    const paymentLinks = {
      findActiveForAppointment: jest.fn().mockResolvedValue([{ id: 'pl-1' }]),
      disable: jest.fn().mockResolvedValue(undefined),
    };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const availability = {
      publicWindows: jest.fn().mockResolvedValue({
        timezone: 'Asia/Riyadh',
        windows: [{ startAt: 's' }],
      }),
    };
    const access = { permitsAutomation: jest.fn().mockResolvedValue(true) };
    const window = new PatientChangeWindowService(tenantSettings as never);
    const cancellation = new PatientCancellationService(
      tenantSettings as never,
      appointments as never,
      links as never,
      paymentLinks as never,
      audit as never,
      window,
    );
    const reschedule = new PatientRescheduleService(
      tenantSettings as never,
      appointments as never,
      availability as never,
      links as never,
      window,
      audit as never,
      access as never,
    );
    return {
      cancellation,
      reschedule,
      appointments,
      links,
      paymentLinks,
      audit,
      availability,
    };
  }

  it('cancelAsPatient: unchanged delegate with origin PATIENT, payment links closed, audited, no link touched', async () => {
    const d = deps();
    await d.cancellation.cancelAsPatient(TENANT, appointment(), 'travel');
    expect(d.appointments.cancel).toHaveBeenCalledWith(
      TENANT,
      null,
      'appt-1',
      { reason: 'travel' },
      AppointmentActionOrigin.PATIENT,
    );
    expect(d.paymentLinks.disable).toHaveBeenCalledWith(TENANT, 'pl-1');
    expect(d.audit.record).toHaveBeenCalledTimes(1);
    expect(d.links.consume).not.toHaveBeenCalled();
  });

  it('cancelAsPatient: the clinic opt-in gates the write (403 DISABLED_BY_CLINIC)', async () => {
    const d = deps({ self_cancellation_enabled: false });
    await expect(
      d.cancellation.cancelAsPatient(TENANT, appointment()),
    ).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      publicContext: { blockedReason: 'DISABLED_BY_CLINIC' },
    });
    expect(d.appointments.cancel).not.toHaveBeenCalled();
  });

  it('cancelAsPatient: inside the change window is WINDOW_CLOSED (409)', async () => {
    const d = deps({
      self_cancellation_enabled: true,
      cancellation_hours: 100,
    });
    await expect(
      d.cancellation.cancelAsPatient(TENANT, appointment()),
    ).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      publicContext: { blockedReason: 'WINDOW_CLOSED' },
    });
  });

  it('cancelViaLink still consumes its link after the cancel and before the audit', async () => {
    const d = deps();
    const order: string[] = [];
    d.links.consume.mockImplementation(async () => void order.push('consume'));
    d.audit.record.mockImplementation(async () => void order.push('audit'));
    await d.cancellation.cancelViaLink(TENANT, {
      id: 'link-1',
      appointment: appointment(),
    } as never);
    expect(order).toEqual(['consume', 'audit']);
  });

  it('rescheduleAsPatient: unchanged delegate, audited with both times, no link claimed', async () => {
    const d = deps();
    await d.reschedule.rescheduleAsPatient(
      TENANT,
      appointment(),
      '2030-01-01T07:00:00Z',
    );
    expect(d.appointments.reschedule).toHaveBeenCalledWith(
      TENANT,
      null,
      'appt-1',
      { newStartAt: '2030-01-01T07:00:00Z' },
      AppointmentActionOrigin.PATIENT,
    );
    expect(d.audit.record.mock.calls[0][3]).toMatchObject({
      newStartAt: '2030-01-01T07:00:00.000Z',
    });
    expect(d.links.consume).not.toHaveBeenCalled();
    expect(d.links.release).not.toHaveBeenCalled();
  });

  it('rescheduleAsPatient: a taken time propagates the 409 and nothing is audited', async () => {
    const d = deps();
    d.appointments.reschedule.mockRejectedValue(
      new AppError(ErrorCode.CONFLICT, {
        message: 'taken',
        status: HttpStatus.CONFLICT,
      }),
    );
    await expect(
      d.reschedule.rescheduleAsPatient(
        TENANT,
        appointment(),
        '2030-01-01T07:00:00Z',
      ),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(d.audit.record).not.toHaveBeenCalled();
  });

  it('rescheduleViaLink still claims the link first and releases it when nothing moved', async () => {
    const d = deps();
    d.links.consume.mockResolvedValue(1);
    d.appointments.reschedule.mockRejectedValue(new Error('slot taken'));
    await expect(
      d.reschedule.rescheduleViaLink(
        TENANT,
        { id: 'link-1', appointment: appointment() } as never,
        'x',
      ),
    ).rejects.toThrow('slot taken');
    expect(d.links.consume).toHaveBeenCalledWith('link-1');
    expect(d.links.release).toHaveBeenCalledWith('link-1');
  });

  it('refreshedAvailability asks for the next 14 clinic-local days', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-30T22:30:00.000Z'));
    try {
      const d = deps();
      const out = await d.reschedule.refreshedAvailability(
        TENANT,
        appointment(),
      );
      const [, query] = d.availability.publicWindows.mock.calls[0];
      expect(query).toMatchObject({
        fromDate: '2026-12-01',
        toDate: '2026-12-15',
        branchId: 'branch-1',
        staffId: 'staff-1',
      });
      expect(out.slots).toEqual([{ startAt: 's' }]);
    } finally {
      jest.useRealTimers();
    }
  });
});
