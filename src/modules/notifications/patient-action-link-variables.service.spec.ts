import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { getRepositoryToken } from '@nestjs/typeorm';

import { PatientActionLinkVariablesService } from './patient-action-link-variables.service';
import { PatientActionLinkService } from '../patient-actions/patient-action-link.service';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { LINK_VARIABLE } from './notification-link-policy';

const TENANT = 't1';
const CUSTOMER = 'cust-1';
const BOTH = new Set([LINK_VARIABLE.CANCEL, LINK_VARIABLE.RESCHEDULE]);

function appt(over: Record<string, unknown> = {}) {
  return {
    id: 'appt-1',
    status: 'CONFIRMED',
    start_at: new Date(Date.now() + 48 * 3600_000),
    customer: { id: CUSTOMER },
    ...over,
  };
}

/**
 * Links are issued at SEND time for exactly what the message uses (messaging
 * audit 2026-11-06), and refused whenever they could not work.
 */
describe('PatientActionLinkVariablesService.issueForMessage', () => {
  let service: PatientActionLinkVariablesService;
  let links: { issue: jest.Mock };
  let appointments: { findOne: jest.Mock };

  beforeEach(async () => {
    links = {
      issue: jest.fn((_t, _a, purpose) =>
        Promise.resolve(
          purpose === 'CANCEL' ? 'cancel-secret' : 'resched-secret',
        ),
      ),
    };
    appointments = { findOne: jest.fn().mockResolvedValue(appt()) };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        PatientActionLinkVariablesService,
        { provide: PatientActionLinkService, useValue: links },
        {
          provide: ConfigService,
          useValue: { get: jest.fn(() => 'https://app.example.test') },
        },
        { provide: getRepositoryToken(Appointment), useValue: appointments },
      ],
    }).compile();
    service = moduleRef.get(PatientActionLinkVariablesService);
  });

  const issue = (over: Record<string, unknown> = {}) =>
    service.issueForMessage(TENANT, {
      trigger: 'appointment.reminder',
      appointmentId: 'appt-1',
      recipientCustomerId: CUSTOMER,
      needed: BOTH,
      ...over,
    } as never);

  it('issues both links for a link-capable trigger and an open appointment', async () => {
    await expect(issue()).resolves.toEqual({
      ok: true,
      variables: {
        cancelUrl: 'https://app.example.test/appointment-action/cancel-secret',
        rescheduleUrl:
          'https://app.example.test/appointment-action/resched-secret',
      },
    });
    // Tenant-scoped read.
    expect(appointments.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'appt-1', tenant: { id: TENANT } },
      }),
    );
  });

  it('issues ONLY the link the message uses', async () => {
    const res = await issue({ needed: new Set([LINK_VARIABLE.RESCHEDULE]) });
    expect(res).toEqual({
      ok: true,
      variables: { rescheduleUrl: expect.any(String) },
    });
    expect(links.issue).toHaveBeenCalledTimes(1);
    expect(links.issue).toHaveBeenCalledWith(
      TENANT,
      expect.anything(),
      'RESCHEDULE',
    );
  });

  it('nothing needed -> nothing issued, nothing read', async () => {
    await expect(issue({ needed: new Set() })).resolves.toEqual({
      ok: true,
      variables: {},
    });
    expect(appointments.findOne).not.toHaveBeenCalled();
    expect(links.issue).not.toHaveBeenCalled();
  });

  it.each([
    'appointment.cancelled',
    'appointment.completed',
    'appointment.no_show',
    'appointment.in_progress',
    'payment.succeeded',
  ])(
    'refuses a %s message (no appointment left to change)',
    async (trigger) => {
      await expect(issue({ trigger })).resolves.toEqual({
        ok: false,
        refusal: 'TRIGGER_UNSUPPORTED',
      });
      expect(links.issue).not.toHaveBeenCalled();
    },
  );

  it.each(['CANCELLED', 'COMPLETED', 'NO_SHOW', 'IN_PROGRESS'])(
    'refuses when the appointment is %s',
    async (status) => {
      appointments.findOne.mockResolvedValue(appt({ status }));
      await expect(issue()).resolves.toEqual({
        ok: false,
        refusal: 'APPOINTMENT_NOT_ACTIONABLE',
      });
      expect(links.issue).not.toHaveBeenCalled();
    },
  );

  it('refuses an appointment that has already started', async () => {
    appointments.findOne.mockResolvedValue(
      appt({ start_at: new Date(Date.now() - 60_000) }),
    );
    await expect(issue()).resolves.toEqual({
      ok: false,
      refusal: 'APPOINTMENT_NOT_ACTIONABLE',
    });
  });

  it("never issues one patient's link to another patient", async () => {
    appointments.findOne.mockResolvedValue(
      appt({ customer: { id: 'someone-else' } }),
    );
    await expect(issue()).resolves.toEqual({
      ok: false,
      refusal: 'NOT_RECIPIENTS_APPOINTMENT',
    });
    expect(links.issue).not.toHaveBeenCalled();
  });

  it('refuses without an appointment (or one of another clinic: the tenant-scoped read finds none)', async () => {
    await expect(issue({ appointmentId: undefined })).resolves.toEqual({
      ok: false,
      refusal: 'NO_APPOINTMENT',
    });
    appointments.findOne.mockResolvedValue(null);
    await expect(issue()).resolves.toEqual({
      ok: false,
      refusal: 'NO_APPOINTMENT',
    });
  });

  it('a link that cannot be written is ISSUE_FAILED (the caller retries), never a partial set', async () => {
    links.issue.mockImplementation((_t, _a, purpose) =>
      purpose === 'CANCEL'
        ? Promise.reject(new Error('db down'))
        : Promise.resolve('x'),
    );
    await expect(issue()).resolves.toEqual({
      ok: false,
      refusal: 'ISSUE_FAILED',
    });
  });

  it('a message with no rule (staff-scheduled) may carry links for its own open appointment', async () => {
    await expect(issue({ trigger: null })).resolves.toMatchObject({ ok: true });
  });
});
