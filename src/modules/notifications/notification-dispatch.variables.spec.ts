import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';

import { NotificationDispatchService } from './notification-dispatch.service';
import { NotificationLogService } from './notification-log.service';
import { NotificationVariableResolver } from './notification-variable-resolver.service';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { Customer } from '../../entities/CRM/Customer';
import { QueueService } from '../../queue/queue.service';
import { TenantRateLimiterService } from '../../queue/tenant-rate-limiter.service';
import { WhatsappExecutionService } from '../whatsapp/whatsapp-execution.service';
import { WhatsappTemplateService } from '../whatsapp/whatsapp-template.service';
import { TransientNotificationError } from './notification-dispatch.errors';
import { NOTIFICATION_CHANNEL, RECIPIENT_TYPE } from './notification.constants';
import { AppError, ErrorCode } from '../../common/errors';
import { NotificationChannelFactory } from './channels/notification-channel.factory';
import { PatientActionLinkVariablesService } from './patient-action-link-variables.service';
import {
  createMockQueryBuilder,
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';
const ID = 'notif-1';

/**
 * Notification → approved WhatsApp template → variables resolved from trusted
 * rows → send. These cover the seam between the dispatcher and the resolver;
 * the resolver's own rules are in its spec.
 */
describe('NotificationDispatchService — template variable binding', () => {
  let service: NotificationDispatchService;
  let scheduled: MockRepository;
  let customers: MockRepository;
  let whatsapp: { sendTemplateMessage: jest.Mock };
  let waTemplates: { findOne: jest.Mock };
  let resolver: { resolve: jest.Mock; renderText: jest.Mock };
  let emailProvider: { send: jest.Mock };
  let linkIssuer: { issueForMessage: jest.Mock };
  let logs: {
    record: jest.Mock;
    completeAttempt: jest.Mock;
    purgeOlderThan: jest.Mock;
  };

  const notification = (over: Record<string, unknown> = {}) => ({
    id: ID,
    tenant: { id: TENANT },
    template: {
      id: 'nt-1',
      channel: NOTIFICATION_CHANNEL.WHATSAPP,
      provider_template_id: 'wa-1',
      variables: { fromTemplate: 'default' },
      content_en: 'hello',
    },
    appointment: { id: 'appt-1' },
    recipient_type: RECIPIENT_TYPE.CUSTOMER,
    recipient_id: 'cust-1',
    variables: { cancelUrl: 'https://app/a/SECRET' },
    ...over,
  });

  beforeEach(async () => {
    scheduled = createMockRepository();
    customers = createMockRepository();
    customers.findOne.mockResolvedValue({
      id: 'cust-1',
      full_name: 'Sara',
      phone: '+966500000000',
      email: 'sara@example.com',
      preferred_locale: null,
      opted_out_at: null,
    });
    whatsapp = { sendTemplateMessage: jest.fn() };
    waTemplates = {
      findOne: jest.fn().mockResolvedValue({
        id: 'wa-1',
        status: 'approved',
        components: {
          components: [
            { type: 'BODY', text: 'Hello {{1}}, see you on {{2}}.' },
          ],
        },
        variable_mapping: { '1': 'patient_name', '2': 'appointment_date' },
      }),
    };
    resolver = {
      resolve: jest.fn().mockResolvedValue({
        variables: { '1': 'Sara', '2': 'Sunday 11 October 2026' },
        unresolved: [],
      }),
      // Email bodies: pass-through unless a test says otherwise.
      renderText: jest.fn((_t: string, text: string) =>
        Promise.resolve({ text, unresolved: [] }),
      ),
    };
    emailProvider = {
      send: jest
        .fn()
        .mockResolvedValue({ success: true, providerRef: 'email-1' }),
    };
    linkIssuer = {
      issueForMessage: jest.fn(
        async (_t: string, input: { needed: Set<string> }) => ({
          ok: true,
          variables: Object.fromEntries(
            [...input.needed].map((n) => [n, `https://app/a/FRESH-${n}`]),
          ),
        }),
      ),
    };
    logs = {
      record: jest.fn().mockResolvedValue(undefined),
      completeAttempt: jest.fn().mockResolvedValue(true),
      purgeOlderThan: jest.fn(),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationDispatchService,
        {
          provide: getRepositoryToken(ScheduledNotification),
          useValue: scheduled,
        },
        { provide: getRepositoryToken(Customer), useValue: customers },
        { provide: NotificationLogService, useValue: logs },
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
          useValue: { get: jest.fn().mockReturnValue('en') },
        },
        {
          provide: NotificationChannelFactory,
          useValue: {
            resolve: jest.fn((c: string) =>
              c === NOTIFICATION_CHANNEL.EMAIL
                ? emailProvider
                : { name: 'meta-whatsapp-cloud' },
            ),
          },
        },
        { provide: WhatsappTemplateService, useValue: waTemplates },
        { provide: NotificationVariableResolver, useValue: resolver },
        { provide: PatientActionLinkVariablesService, useValue: linkIssuer },
      ],
    }).compile();
    service = moduleRef.get(NotificationDispatchService);
  });

  afterEach(() => jest.clearAllMocks());

  const claim = () => {
    const qb = createMockQueryBuilder();
    qb.execute.mockResolvedValue({ affected: 1 });
    scheduled.createQueryBuilder.mockReturnValueOnce(qb);
  };

  it('sends the RESOLVED values (not the raw defaults), for the right template and tenant', async () => {
    claim();
    scheduled.findOne.mockResolvedValueOnce(notification());
    scheduled.update.mockResolvedValue({ affected: 1 });
    whatsapp.sendTemplateMessage.mockResolvedValueOnce({
      status: 'SENT',
      providerMessageId: 'wamid.1',
    });

    const res = await service.processScheduled(TENANT, ID);

    expect(res).toEqual({ status: 'sent', providerRef: 'wamid.1' });
    expect(waTemplates.findOne).toHaveBeenCalledWith(TENANT, 'wa-1');
    // The resolver gets the loaded (tenant-scoped) customer and the notification's own appointment.
    expect(resolver.resolve).toHaveBeenCalledWith(
      TENANT,
      expect.objectContaining({ id: 'wa-1' }),
      expect.objectContaining({
        appointmentId: 'appt-1',
        customer: expect.objectContaining({ id: 'cust-1' }),
        // defaults + per-notification values are handed over — EXCEPT a link
        // stored on the row (possibly expired): links are issued at send time.
        supplied: { fromTemplate: 'default' },
      }),
    );
    expect(whatsapp.sendTemplateMessage).toHaveBeenCalledWith(TENANT, 'wa-1', {
      customerId: 'cust-1',
      variables: { '1': 'Sara', '2': 'Sunday 11 October 2026' },
    });
  });

  it('never calls WhatsApp when a placeholder cannot be resolved — falls back to email, naming the placeholder', async () => {
    claim();
    scheduled.findOne.mockResolvedValueOnce(notification());
    scheduled.update.mockResolvedValue({ affected: 1 });
    resolver.resolve.mockResolvedValueOnce({
      variables: { '1': 'Sara' },
      unresolved: [{ placeholder: '2', source: 'appointment_date' }],
    });

    const res = await service.processScheduled(TENANT, ID);

    expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
    expect(emailProvider.send).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ status: 'sent', providerRef: 'email-1' });
  });

  it('fails permanently (reason names the placeholder) when unresolved AND there is no email', async () => {
    customers.findOne.mockResolvedValue({
      id: 'cust-1',
      phone: '+966500000000',
      email: null,
      opted_out_at: null,
    });
    claim();
    scheduled.findOne.mockResolvedValueOnce(notification());
    scheduled.update.mockResolvedValue({ affected: 1 });
    resolver.resolve.mockResolvedValueOnce({
      variables: {},
      unresolved: [{ placeholder: '2', source: 'appointment_date' }],
    });

    const res = await service.processScheduled(TENANT, ID);

    expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
    expect(res).toMatchObject({ status: 'failed_permanent' });
    expect((res as { reason: string }).reason).toContain('{{2}}');
  });

  it('a template that was deleted/refused (404/422 from the template service) is permanent, not retried', async () => {
    claim();
    scheduled.findOne.mockResolvedValueOnce(notification());
    scheduled.update.mockResolvedValue({ affected: 1 });
    customers.findOne.mockResolvedValue({
      id: 'cust-1',
      phone: '+966500000000',
      email: null,
      opted_out_at: null,
    });
    waTemplates.findOne.mockRejectedValueOnce(
      new AppError(ErrorCode.NOT_FOUND, { message: 'Template not found' }),
    );

    const res = await service.processScheduled(TENANT, ID);

    expect(res).toMatchObject({ status: 'failed_permanent' });
    expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
  });

  it('a send REFUSED because the template is not approved falls back to email (never retried against Meta)', async () => {
    claim();
    scheduled.findOne.mockResolvedValueOnce(notification());
    scheduled.update.mockResolvedValue({ affected: 1 });
    whatsapp.sendTemplateMessage.mockRejectedValueOnce(
      new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Only approved templates can be sent (current: "paused")',
      }),
    );

    const res = await service.processScheduled(TENANT, ID);

    expect(emailProvider.send).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ status: 'sent', providerRef: 'email-1' });
  });

  it('a transient provider failure re-schedules once and signals retry — it does not loop', async () => {
    claim();
    scheduled.findOne.mockResolvedValueOnce(notification());
    scheduled.update.mockResolvedValue({ affected: 1 });
    whatsapp.sendTemplateMessage.mockResolvedValueOnce({
      status: 'FAILED',
      error: '500: down',
    });

    await expect(service.processScheduled(TENANT, ID)).rejects.toBeInstanceOf(
      TransientNotificationError,
    );
    expect(whatsapp.sendTemplateMessage).toHaveBeenCalledTimes(1);
  });

  it('a replay after the send phase was entered is refused (no second WhatsApp message)', async () => {
    claim();
    scheduled.findOne.mockResolvedValueOnce(notification());
    // send_attempted already true → the guard UPDATE affects nothing
    scheduled.update
      .mockResolvedValueOnce({ affected: 0 })
      .mockResolvedValue({ affected: 1 });

    const res = await service.processScheduled(TENANT, ID);

    expect(res).toMatchObject({
      status: 'noop',
      reason: 'duplicate-send-prevented',
    });
    expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
    expect(emailProvider.send).not.toHaveBeenCalled();
  });

  // MSG-03 — email bodies used to go out with their placeholders verbatim.
  describe('email body rendering (messaging audit MSG-03)', () => {
    const emailOnly = () =>
      notification({
        template: {
          id: 'nt-2',
          channel: NOTIFICATION_CHANNEL.EMAIL,
          variables: {},
          content_en: 'Hi {{customerName}}, cancel here: {cancelUrl}',
        },
      });

    it('sends the RENDERED body, with a FRESH link issued at send time (the stored one is never used)', async () => {
      claim();
      scheduled.findOne.mockResolvedValueOnce(emailOnly());
      scheduled.update.mockResolvedValue({ affected: 1 });
      resolver.renderText.mockImplementation(
        async (
          _t: string,
          text: string,
          input: { supplied: Record<string, string> },
        ) => ({
          text: text
            .replace('{{customerName}}', 'Sara')
            .replace('{cancelUrl}', input.supplied.cancelUrl),
          unresolved: [],
        }),
      );
      const res = await service.processScheduled(TENANT, ID);
      expect(res).toEqual({ status: 'sent', providerRef: 'email-1' });
      // Only the link the body uses, for this recipient and appointment.
      expect(linkIssuer.issueForMessage).toHaveBeenCalledWith(TENANT, {
        trigger: null,
        appointmentId: 'appt-1',
        recipientCustomerId: 'cust-1',
        needed: new Set(['cancelUrl']),
      });
      expect(resolver.renderText).toHaveBeenCalledWith(
        TENANT,
        'Hi {{customerName}}, cancel here: {cancelUrl}',
        expect.objectContaining({
          appointmentId: 'appt-1',
          supplied: { cancelUrl: 'https://app/a/FRESH-cancelUrl' },
          language: 'en',
        }),
      );
      expect(emailProvider.send).toHaveBeenCalledWith(
        expect.objectContaining({
          contentEn: 'Hi Sara, cancel here: https://app/a/FRESH-cancelUrl',
        }),
      );
      // One attempt -> one log row, linked to its notification.
      expect(logs.record).toHaveBeenCalledTimes(1);
      expect(logs.record).toHaveBeenCalledWith(
        TENANT,
        expect.objectContaining({
          status: 'SENT',
          channel: NOTIFICATION_CHANNEL.EMAIL,
          scheduledNotificationId: ID,
          notificationTemplateId: 'nt-2',
        }),
      );
    });

    it('a placeholder that cannot be filled blocks the email (UNRESOLVED_VARIABLE), never a literal {{x}}', async () => {
      claim();
      scheduled.findOne.mockResolvedValueOnce(emailOnly());
      scheduled.update.mockResolvedValue({ affected: 1 });
      resolver.renderText.mockResolvedValue({
        text: 'x',
        unresolved: ['customerName'],
      });
      // The link itself is available; only the name placeholder is not.
      const res = await service.processScheduled(TENANT, ID);
      expect(res).toMatchObject({ status: 'failed_permanent' });
      expect((res as { reason: string }).reason).toContain('{{customerName}}');
      expect(emailProvider.send).not.toHaveBeenCalled();
      expect(scheduled.update).toHaveBeenCalledWith(
        { id: ID },
        expect.objectContaining({ skip_reason: 'UNRESOLVED_VARIABLE' }),
      );
    });
  });
  // Messaging audit 2026-11-06 (round 2) — links per trigger, at send time.
  describe('cancel / reschedule links', () => {
    const linkBound = () =>
      waTemplates.findOne.mockResolvedValue({
        id: 'wa-1',
        status: 'approved',
        components: {
          components: [
            { type: 'BODY', text: 'Hi {{1}}, change it here {{2}}' },
          ],
        },
        variable_mapping: { '1': 'patient_name', '2': 'reschedule_url' },
      });

    it('a WhatsApp template bound to a link gets a FRESH one for its own trigger', async () => {
      claim();
      linkBound();
      scheduled.findOne.mockResolvedValueOnce(
        (() => {
          const start = new Date(Date.now() + 25 * 3600_000);
          return notification({
            source_ref: 'appointment-reminder:appt-1:1440',
            notification_rule: null,
            appointment: { id: 'appt-1', status: 'CONFIRMED', start_at: start },
            scheduled_at: new Date(start.getTime() - 1440 * 60_000),
          });
        })(),
      );
      scheduled.update.mockResolvedValue({ affected: 1 });
      whatsapp.sendTemplateMessage.mockResolvedValueOnce({
        status: 'SENT',
        providerMessageId: 'wamid.L',
        logId: 'log-seam',
      });
      await expect(service.processScheduled(TENANT, ID)).resolves.toEqual({
        status: 'sent',
        providerRef: 'wamid.L',
      });
      expect(linkIssuer.issueForMessage).toHaveBeenCalledWith(TENANT, {
        trigger: 'appointment.reminder',
        appointmentId: 'appt-1',
        recipientCustomerId: 'cust-1',
        needed: new Set(['rescheduleUrl']),
      });
      expect(resolver.resolve).toHaveBeenCalledWith(
        TENANT,
        expect.anything(),
        expect.objectContaining({
          supplied: {
            fromTemplate: 'default',
            rescheduleUrl: 'https://app/a/FRESH-rescheduleUrl',
          },
        }),
      );
    });

    it('a template with no link issues none (no credential minted for nothing)', async () => {
      claim();
      scheduled.findOne.mockResolvedValueOnce(notification());
      scheduled.update.mockResolvedValue({ affected: 1 });
      whatsapp.sendTemplateMessage.mockResolvedValueOnce({
        status: 'SENT',
        providerMessageId: 'wamid.N',
      });
      await service.processScheduled(TENANT, ID);
      expect(linkIssuer.issueForMessage).not.toHaveBeenCalled();
    });

    it('a link the trigger cannot carry blocks the message: LINK_UNAVAILABLE, nothing sent, no email fallback', async () => {
      claim();
      linkBound();
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          notification_rule: { trigger_event: 'appointment.cancelled' },
        }),
      );
      scheduled.update.mockResolvedValue({ affected: 1 });
      linkIssuer.issueForMessage.mockResolvedValueOnce({
        ok: false,
        refusal: 'TRIGGER_UNSUPPORTED',
      });
      const res = await service.processScheduled(TENANT, ID);
      expect(res).toMatchObject({ status: 'failed_permanent' });
      expect((res as { reason: string }).reason).toContain(
        'TRIGGER_UNSUPPORTED',
      );
      expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
      expect(emailProvider.send).not.toHaveBeenCalled();
      expect(scheduled.update).toHaveBeenCalledWith(
        { id: ID },
        expect.objectContaining({ skip_reason: 'LINK_UNAVAILABLE' }),
      );
    });

    it('a link that could not be WRITTEN is retried (transient), the send phase released', async () => {
      claim();
      linkBound();
      scheduled.findOne.mockResolvedValueOnce(notification());
      scheduled.update.mockResolvedValue({ affected: 1 });
      linkIssuer.issueForMessage.mockResolvedValueOnce({
        ok: false,
        refusal: 'ISSUE_FAILED',
      });
      await expect(service.processScheduled(TENANT, ID)).rejects.toBeInstanceOf(
        TransientNotificationError,
      );
      expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
      expect(scheduled.update).toHaveBeenCalledWith(
        { id: ID },
        expect.objectContaining({ status: 'SCHEDULED', send_attempted: false }),
      );
    });
  });

  // MSG-11 — one notification_logs row per delivery attempt.
  describe('delivery attempt log (MSG-11)', () => {
    const sendWith = (result: Record<string, unknown>) => {
      claim();
      scheduled.findOne.mockResolvedValueOnce(notification());
      scheduled.update.mockResolvedValue({ affected: 1 });
      whatsapp.sendTemplateMessage.mockResolvedValueOnce(result);
    };

    it('SENT: completes the send seam row instead of adding a second one', async () => {
      sendWith({
        status: 'SENT',
        providerMessageId: 'wamid.1',
        logId: 'log-seam',
      });
      await service.processScheduled(TENANT, ID);
      expect(logs.completeAttempt).toHaveBeenCalledWith(TENANT, 'log-seam', {
        scheduledNotificationId: ID,
        notificationTemplateId: 'nt-1',
      });
      expect(logs.record).not.toHaveBeenCalled();
    });

    it('timeout (SEND_UNCERTAIN): the seam row takes the final verdict', async () => {
      sendWith({
        status: 'FAILED',
        ambiguous: true,
        error: 'timeout',
        logId: 'log-seam',
      });
      await service.processScheduled(TENANT, ID);
      expect(logs.completeAttempt).toHaveBeenCalledWith(
        TENANT,
        'log-seam',
        expect.objectContaining({
          status: 'SEND_UNCERTAIN',
          errorMessage: expect.stringContaining('META_OUTCOME_UNKNOWN'),
          scheduledNotificationId: ID,
        }),
      );
      expect(logs.record).not.toHaveBeenCalled();
    });

    it("transient FAILED: the seam row keeps Meta's own error, no duplicate row", async () => {
      sendWith({
        status: 'FAILED',
        errorCode: 130429,
        error: 'throttled',
        logId: 'log-seam',
      });
      await expect(service.processScheduled(TENANT, ID)).rejects.toBeInstanceOf(
        TransientNotificationError,
      );
      expect(logs.completeAttempt).toHaveBeenCalledWith(TENANT, 'log-seam', {
        scheduledNotificationId: ID,
        notificationTemplateId: 'nt-1',
      });
      expect(logs.record).not.toHaveBeenCalled();
    });

    it("permanent WhatsApp failure + email fallback: TWO attempts, TWO rows (WhatsApp keeps Meta's code)", async () => {
      sendWith({
        status: 'FAILED',
        errorCode: 131026,
        error: 'undeliverable',
        logId: 'log-seam',
      });
      const res = await service.processScheduled(TENANT, ID);
      expect(res).toEqual({ status: 'sent', providerRef: 'email-1' });
      expect(logs.completeAttempt).toHaveBeenCalledWith(
        TENANT,
        'log-seam',
        expect.objectContaining({
          status: 'FAILED',
          errorMessage: expect.stringContaining('131026'),
        }),
      );
      expect(logs.record).toHaveBeenCalledTimes(1);
      expect(logs.record).toHaveBeenCalledWith(
        TENANT,
        expect.objectContaining({
          channel: 'EMAIL',
          status: 'SENT',
          scheduledNotificationId: ID,
        }),
      );
    });

    it('the seam row cannot be found: the attempt is still logged (inserted), never lost', async () => {
      logs.completeAttempt.mockResolvedValueOnce(false);
      sendWith({
        status: 'SENT',
        providerMessageId: 'wamid.2',
        logId: 'log-gone',
      });
      await service.processScheduled(TENANT, ID);
      expect(logs.record).toHaveBeenCalledTimes(1);
      expect(logs.record).toHaveBeenCalledWith(
        TENANT,
        expect.objectContaining({
          status: 'SENT',
          providerRef: 'wamid.2',
          scheduledNotificationId: ID,
        }),
      );
    });
  });
});
