import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';

import { NotificationDispatchService } from './notification-dispatch.service';
import { NotificationLogService } from './notification-log.service';
import { NotificationVariableResolver } from './notification-variable-resolver.service';
import { PatientActionLinkVariablesService } from './patient-action-link-variables.service';
import { NotificationChannelFactory } from './channels/notification-channel.factory';
import {
  NOTIFICATION_CHANNEL,
  RECIPIENT_TYPE,
  REVIEW_REQUEST_TEMPLATE_TYPE,
} from './notification.constants';
import {
  linksInText,
  linksInWhatsappTemplate,
  triggerOfRow,
} from './notification-link-policy';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { Customer } from '../../entities/CRM/Customer';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { QueueService } from '../../queue/queue.service';
import { TenantRateLimiterService } from '../../queue/tenant-rate-limiter.service';
import { WhatsappExecutionService } from '../whatsapp/whatsapp-execution.service';
import { WhatsappTemplateService } from '../whatsapp/whatsapp-template.service';
import { PatientActionLinkService } from '../patient-actions/patient-action-link.service';
import { AccessControlService } from '../subscription-billing/access-control.service';
import {
  createMockQueryBuilder,
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';
const ID = 'notif-r1';
const SECRET = 'S3cr3t_review-link-0123456789abcdefghijk';
const MARKETPLACE = 'https://book.example.test';

/**
 * Spec 022 (T064) — the review link inside the post-visit review request.
 *
 * Runs the REAL dispatcher, link issuer and variable resolver together; only
 * the database, Meta and the link store are stand-ins. Pins that the exact
 * link issued for THIS visit reaches the WhatsApp template's bound body
 * placeholder and its link button, and that nothing goes out when the visit is
 * not reviewable.
 */
describe('Review request → WhatsApp template carries the visit review link (T064)', () => {
  let service: NotificationDispatchService;
  let scheduled: MockRepository;
  let customers: MockRepository;
  let whatsapp: { sendTemplateMessage: jest.Mock };
  let waTemplates: { findOne: jest.Mock };
  let links: { issue: jest.Mock; issueReview: jest.Mock };
  let appointments: { findOne: jest.Mock; manager: { query: jest.Mock } };
  let access: { resolve: jest.Mock };
  let email: { send: jest.Mock };

  const env: Record<string, string> = {
    PATIENT_OTP_ENABLED: 'true',
    PATIENT_PORTAL_ENABLED: 'true',
    MARKETPLACE_PUBLIC_URL: MARKETPLACE,
  };

  const visit = (over: Record<string, unknown> = {}) => ({
    id: 'appt-1',
    status: 'COMPLETED',
    start_at: new Date(Date.now() - 3 * 3600_000),
    end_at: new Date(Date.now() - 2 * 3600_000),
    completed_at: new Date(Date.now() - 2 * 3600_000),
    booked_timezone: 'Asia/Riyadh',
    customer: { id: 'cust-1' },
    branch: { id: 'b1', name: 'Olaya', timezone: 'Asia/Riyadh' },
    staff: { id: 's1', user: { id: 'u1', full_name: 'Dr Huda' } },
    ...over,
  });

  /** The row ReviewRequestListener schedules (no rule; deterministic source_ref). */
  const reviewRequest = (over: Record<string, unknown> = {}) => ({
    id: ID,
    tenant: { id: TENANT },
    template: {
      id: 'nt-review',
      type: REVIEW_REQUEST_TEMPLATE_TYPE,
      channel: NOTIFICATION_CHANNEL.WHATSAPP,
      provider_template_id: 'wa-review',
      variables: {},
      content_en: 'How was your visit?',
    },
    appointment: { id: 'appt-1', status: 'COMPLETED' },
    notification_rule: null,
    source_ref: 'review-request:appt-1:60',
    recipient_type: RECIPIENT_TYPE.CUSTOMER,
    recipient_id: 'cust-1',
    // A stale / forged value on the row is never what gets sent.
    variables: {
      reviewUrl: 'https://evil.example/review/forged-token-xxxxxxxx',
    },
    ...over,
  });

  /** An approved review template: link in the body AND a dynamic URL button. */
  const reviewTemplate = {
    id: 'wa-review',
    status: 'approved',
    language: 'en',
    components: {
      components: [
        { type: 'BODY', text: 'Hi {{1}}, how was {{2}}? Rate it: {{3}}' },
        {
          type: 'BUTTONS',
          buttons: [
            {
              type: 'URL',
              text: 'Write a review',
              url: `${MARKETPLACE}/review/{{1}}`,
            },
          ],
        },
      ],
    },
    variable_mapping: {
      '1': 'patient_first_name',
      '2': 'doctor_name',
      '3': 'review_url',
      button_0: 'review_token',
    },
  };

  beforeEach(async () => {
    scheduled = createMockRepository();
    customers = createMockRepository();
    customers.findOne.mockResolvedValue({
      id: 'cust-1',
      full_name: 'Sara Ahmed',
      phone: '+966500000000',
      email: 'sara@example.com',
      preferred_locale: null,
      opted_out_at: null,
    });
    whatsapp = {
      sendTemplateMessage: jest
        .fn()
        .mockResolvedValue({ status: 'SENT', providerMessageId: 'wamid.R' }),
    };
    waTemplates = { findOne: jest.fn().mockResolvedValue(reviewTemplate) };
    links = {
      issue: jest.fn(),
      issueReview: jest.fn().mockResolvedValue(SECRET),
    };
    appointments = {
      findOne: jest.fn().mockResolvedValue(visit()),
      manager: { query: jest.fn().mockResolvedValue([]) },
    };
    access = { resolve: jest.fn().mockResolvedValue({ allowed: true }) };
    email = {
      send: jest.fn().mockResolvedValue({ success: true, providerRef: 'e-1' }),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationDispatchService,
        NotificationVariableResolver,
        PatientActionLinkVariablesService,
        {
          provide: getRepositoryToken(ScheduledNotification),
          useValue: scheduled,
        },
        { provide: getRepositoryToken(Customer), useValue: customers },
        { provide: getRepositoryToken(Appointment), useValue: appointments },
        {
          provide: getRepositoryToken(Tenant),
          useValue: { findOne: jest.fn() },
        },
        {
          provide: NotificationLogService,
          useValue: {
            record: jest.fn().mockResolvedValue(undefined),
            completeAttempt: jest.fn().mockResolvedValue(true),
            purgeOlderThan: jest.fn(),
          },
        },
        {
          provide: QueueService,
          useValue: { enqueueNotificationDispatchBulk: jest.fn() },
        },
        {
          provide: TenantRateLimiterService,
          useValue: { consume: jest.fn().mockResolvedValue({ allowed: true }) },
        },
        { provide: WhatsappExecutionService, useValue: whatsapp },
        {
          provide: ConfigService,
          useValue: { get: jest.fn((k: string) => env[k] ?? 'en') },
        },
        {
          provide: NotificationChannelFactory,
          useValue: {
            resolve: jest.fn((c: string) =>
              c === NOTIFICATION_CHANNEL.EMAIL
                ? email
                : { name: 'meta-whatsapp-cloud' },
            ),
          },
        },
        { provide: WhatsappTemplateService, useValue: waTemplates },
        { provide: PatientActionLinkService, useValue: links },
        { provide: AccessControlService, useValue: access },
      ],
    }).compile();
    service = moduleRef.get(NotificationDispatchService);
  });

  afterEach(() => jest.clearAllMocks());

  const claimAndLoad = (row = reviewRequest()) => {
    const qb = createMockQueryBuilder();
    qb.execute.mockResolvedValue({ affected: 1 });
    scheduled.createQueryBuilder.mockReturnValueOnce(qb);
    scheduled.findOne.mockResolvedValueOnce(row);
    scheduled.update.mockResolvedValue({ affected: 1 });
  };

  it('policy: a review-request row is its own trigger, and the template asks for the review link', () => {
    expect(triggerOfRow(reviewRequest())).toBe('appointment.review_request');
    expect(linksInWhatsappTemplate(reviewTemplate)).toEqual(
      new Set(['reviewUrl']),
    );
    expect(linksInText('Rate us: {reviewUrl} or {{ review_url }}')).toEqual(
      new Set(['reviewUrl']),
    );
  });

  it('sends the template with THIS visit’s fresh review link in the body and the button', async () => {
    claimAndLoad();

    await expect(service.processScheduled(TENANT, ID)).resolves.toEqual({
      status: 'sent',
      providerRef: 'wamid.R',
    });

    expect(links.issueReview).toHaveBeenCalledTimes(1);
    expect(links.issueReview).toHaveBeenCalledWith(
      TENANT,
      expect.objectContaining({ id: 'appt-1' }),
    );
    expect(whatsapp.sendTemplateMessage).toHaveBeenCalledTimes(1);
    expect(whatsapp.sendTemplateMessage).toHaveBeenCalledWith(
      TENANT,
      'wa-review',
      {
        customerId: 'cust-1',
        variables: expect.objectContaining({
          '1': 'Sara',
          '2': 'Dr Huda',
          '3': `${MARKETPLACE}/review/${SECRET}`,
          // Meta appends exactly the secret to the button's fixed base.
          button_0: SECRET,
        }),
      },
    );
    const sent = whatsapp.sendTemplateMessage.mock.calls[0][2].variables;
    // The forged value stored on the row was dropped, not sent.
    expect(JSON.stringify(sent)).not.toContain('evil.example');
    // No phone number or full name inside the link.
    expect(sent['3']).not.toContain('966500000000');
    expect(sent['3']).not.toContain('Sara');
  });

  it.each([
    ['another patient’s visit', { customer: { id: 'someone-else' } }],
    [
      'a visit completed 91 days ago',
      {
        completed_at: new Date(Date.now() - 91 * 24 * 3600_000),
        end_at: new Date(Date.now() - 91 * 24 * 3600_000),
      },
    ],
  ])(
    '%s: no link, no WhatsApp message, no email fallback',
    async (_n, over) => {
      appointments.findOne.mockResolvedValue(visit(over));
      claimAndLoad();

      const res = await service.processScheduled(TENANT, ID);

      expect(res).toMatchObject({ status: 'failed_permanent' });
      expect(links.issueReview).not.toHaveBeenCalled();
      expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
      expect(email.send).not.toHaveBeenCalled();
      expect(scheduled.update).toHaveBeenCalledWith(
        { id: ID },
        expect.objectContaining({ skip_reason: 'LINK_UNAVAILABLE' }),
      );
    },
  );

  it('a visit that already has a review gets no second request', async () => {
    appointments.manager.query.mockResolvedValue([{ '?column?': 1 }]);
    claimAndLoad();

    const res = await service.processScheduled(TENANT, ID);

    expect(res).toMatchObject({ status: 'failed_permanent' });
    expect((res as { reason: string }).reason).toContain('REVIEW_NOT_ELIGIBLE');
    expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
  });

  it('a review template whose message carries no link still sends, and mints no link', async () => {
    waTemplates.findOne.mockResolvedValue({
      ...reviewTemplate,
      components: {
        components: [{ type: 'BODY', text: 'Hi {{1}}, thanks for visiting.' }],
      },
      variable_mapping: { '1': 'patient_first_name' },
    });
    claimAndLoad();

    await expect(service.processScheduled(TENANT, ID)).resolves.toMatchObject({
      status: 'sent',
    });
    expect(links.issueReview).not.toHaveBeenCalled();
  });

  it('a review link is never handed to a booking-confirmation message', async () => {
    claimAndLoad(
      reviewRequest({
        source_ref: null,
        notification_rule: { trigger_event: 'appointment.confirmed' },
        template: { ...reviewRequest().template, type: 'confirmation' },
        appointment: { id: 'appt-1', status: 'CONFIRMED' },
      }),
    );

    const res = await service.processScheduled(TENANT, ID);

    expect(res).toMatchObject({ status: 'failed_permanent' });
    expect((res as { reason: string }).reason).toContain('TRIGGER_UNSUPPORTED');
    expect(links.issueReview).not.toHaveBeenCalled();
    expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
  });
});
