import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { getRepositoryToken } from '@nestjs/typeorm';

import { PatientActionLinkVariablesService } from './patient-action-link-variables.service';
import { PatientActionLinkService } from '../patient-actions/patient-action-link.service';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import {
  LINK_VARIABLE,
  REVIEW_REQUEST_TRIGGER,
} from './notification-link-policy';
import { AccessControlService } from '../subscription-billing/access-control.service';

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

/**
 * Spec 022 (T064) — the review link a post-visit review request carries. Issued
 * only for the recipient's own, still-reviewable visit; the URL is the
 * marketplace review page with an opaque secret and nothing else.
 */
describe('PatientActionLinkVariablesService.issueForMessage — review link (T064)', () => {
  const REVIEW = new Set([LINK_VARIABLE.REVIEW]);
  const SECRET = 'r'.repeat(43);
  let service: PatientActionLinkVariablesService;
  let links: { issue: jest.Mock; issueReview: jest.Mock };
  let appointments: { findOne: jest.Mock; manager: { query: jest.Mock } };
  let access: { resolve: jest.Mock };
  let env: Record<string, string | undefined>;

  const completed = (over: Record<string, unknown> = {}) => ({
    id: 'appt-1',
    status: 'COMPLETED',
    start_at: new Date(Date.now() - 3 * 3600_000),
    end_at: new Date(Date.now() - 2 * 3600_000),
    completed_at: new Date(Date.now() - 2 * 3600_000),
    customer: { id: CUSTOMER },
    ...over,
  });

  beforeEach(async () => {
    env = {
      PATIENT_OTP_ENABLED: 'true',
      PATIENT_PORTAL_ENABLED: 'true',
      MARKETPLACE_PUBLIC_URL: 'https://book.example.test/',
    };
    links = {
      issue: jest.fn().mockResolvedValue('x'),
      issueReview: jest.fn().mockResolvedValue(SECRET),
    };
    appointments = {
      findOne: jest.fn().mockResolvedValue(completed()),
      manager: { query: jest.fn().mockResolvedValue([]) },
    };
    access = { resolve: jest.fn().mockResolvedValue({ allowed: true }) };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        PatientActionLinkVariablesService,
        { provide: PatientActionLinkService, useValue: links },
        {
          provide: ConfigService,
          useValue: { get: jest.fn((k: string) => env[k]) },
        },
        { provide: getRepositoryToken(Appointment), useValue: appointments },
        { provide: AccessControlService, useValue: access },
      ],
    }).compile();
    service = moduleRef.get(PatientActionLinkVariablesService);
  });

  const issue = (over: Record<string, unknown> = {}) =>
    service.issueForMessage(TENANT, {
      trigger: REVIEW_REQUEST_TRIGGER,
      appointmentId: 'appt-1',
      recipientCustomerId: CUSTOMER,
      needed: REVIEW,
      ...over,
    } as never);

  it('issues a marketplace review URL holding only the opaque secret', async () => {
    const res = await issue();
    expect(res).toEqual({
      ok: true,
      variables: { reviewUrl: `https://book.example.test/review/${SECRET}` },
    });
    const url = (res as { variables: Record<string, string> }).variables
      .reviewUrl;
    // No appointment id, customer id, phone or tenant in the link.
    expect(url).not.toContain('appt-1');
    expect(url).not.toContain(CUSTOMER);
    expect(url).not.toContain(TENANT);
    // A REVIEW-purpose link for exactly this tenant and appointment.
    expect(links.issueReview).toHaveBeenCalledWith(
      TENANT,
      expect.objectContaining({ id: 'appt-1' }),
    );
    expect(links.issue).not.toHaveBeenCalled();
    // Existing-review check and entitlement are both tenant-scoped.
    expect(appointments.manager.query).toHaveBeenCalledWith(
      expect.stringContaining('"customer_reviews"'),
      ['appt-1', TENANT],
    );
    expect(access.resolve).toHaveBeenCalledWith(TENANT, 'reviews');
  });

  it('defaults to the production marketplace when MARKETPLACE_PUBLIC_URL is unset', async () => {
    env.MARKETPLACE_PUBLIC_URL = undefined;
    await expect(issue()).resolves.toEqual({
      ok: true,
      variables: { reviewUrl: `https://book.ziyaratech.com/review/${SECRET}` },
    });
  });

  it('is also allowed for a clinic rule on appointment.completed', async () => {
    await expect(
      issue({ trigger: 'appointment.completed' }),
    ).resolves.toMatchObject({ ok: true });
  });

  it.each([
    null,
    'appointment.confirmed',
    'appointment.reminder',
    'appointment.cancelled',
    'payment.succeeded',
  ])('refuses a review link in a %s message', async (trigger) => {
    await expect(issue({ trigger })).resolves.toEqual({
      ok: false,
      refusal: 'TRIGGER_UNSUPPORTED',
    });
    expect(links.issueReview).not.toHaveBeenCalled();
  });

  it("never issues a review link for another patient's visit", async () => {
    appointments.findOne.mockResolvedValue(
      completed({ customer: { id: 'someone-else' } }),
    );
    await expect(issue()).resolves.toEqual({
      ok: false,
      refusal: 'NOT_RECIPIENTS_APPOINTMENT',
    });
    expect(links.issueReview).not.toHaveBeenCalled();
  });

  it.each(['CONFIRMED', 'CANCELLED', 'NO_SHOW', 'IN_PROGRESS'])(
    'refuses a visit that is %s (only completed visits are reviewed)',
    async (status) => {
      appointments.findOne.mockResolvedValue(completed({ status }));
      await expect(issue()).resolves.toEqual({
        ok: false,
        refusal: 'REVIEW_NOT_ELIGIBLE',
      });
      expect(links.issueReview).not.toHaveBeenCalled();
    },
  );

  it('refuses a visit completed more than 90 days ago', async () => {
    const old = new Date(Date.now() - 91 * 24 * 3600_000);
    appointments.findOne.mockResolvedValue(
      completed({ completed_at: old, end_at: old }),
    );
    await expect(issue()).resolves.toEqual({
      ok: false,
      refusal: 'REVIEW_NOT_ELIGIBLE',
    });
  });

  it('refuses a visit that already has a review (one per appointment)', async () => {
    appointments.manager.query.mockResolvedValue([{ '?column?': 1 }]);
    await expect(issue()).resolves.toEqual({
      ok: false,
      refusal: 'REVIEW_NOT_ELIGIBLE',
    });
    expect(links.issueReview).not.toHaveBeenCalled();
  });

  it("refuses when the clinic's plan does not include reviews", async () => {
    access.resolve.mockResolvedValue({ allowed: false });
    await expect(issue()).resolves.toEqual({
      ok: false,
      refusal: 'REVIEW_NOT_ELIGIBLE',
    });
  });

  it.each(['PATIENT_OTP_ENABLED', 'PATIENT_PORTAL_ENABLED'])(
    'refuses while %s is off (the review page could not sign the patient in)',
    async (flag) => {
      env[flag] = 'false';
      await expect(issue()).resolves.toEqual({
        ok: false,
        refusal: 'REVIEW_NOT_ELIGIBLE',
      });
      expect(appointments.findOne).toHaveBeenCalled();
      expect(links.issueReview).not.toHaveBeenCalled();
    },
  );

  it('an eligibility check that fails to run is ISSUE_FAILED (retried), never a link issued unchecked', async () => {
    appointments.manager.query.mockRejectedValue(new Error('db down'));
    await expect(issue()).resolves.toEqual({
      ok: false,
      refusal: 'ISSUE_FAILED',
    });
    expect(links.issueReview).not.toHaveBeenCalled();
  });

  it('a review message cannot smuggle a cancel / reschedule link for the finished visit', async () => {
    await expect(
      issue({ needed: new Set([LINK_VARIABLE.REVIEW, LINK_VARIABLE.CANCEL]) }),
    ).resolves.toEqual({ ok: false, refusal: 'TRIGGER_UNSUPPORTED' });
  });

  it('without the entitlement service the review link is refused (fail closed)', async () => {
    const bare = await Test.createTestingModule({
      providers: [
        PatientActionLinkVariablesService,
        { provide: PatientActionLinkService, useValue: links },
        {
          provide: ConfigService,
          useValue: { get: jest.fn((k: string) => env[k]) },
        },
        { provide: getRepositoryToken(Appointment), useValue: appointments },
      ],
    }).compile();
    await expect(
      bare.get(PatientActionLinkVariablesService).issueForMessage(TENANT, {
        trigger: REVIEW_REQUEST_TRIGGER,
        appointmentId: 'appt-1',
        recipientCustomerId: CUSTOMER,
        needed: REVIEW,
      }),
    ).resolves.toEqual({ ok: false, refusal: 'REVIEW_NOT_ELIGIBLE' });
  });
});
