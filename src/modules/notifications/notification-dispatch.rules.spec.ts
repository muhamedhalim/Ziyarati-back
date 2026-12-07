import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';

import { NotificationDispatchService } from './notification-dispatch.service';
import { NotificationLogService } from './notification-log.service';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { Customer } from '../../entities/CRM/Customer';
import { QueueService } from '../../queue/queue.service';
import { TenantRateLimiterService } from '../../queue/tenant-rate-limiter.service';
import { WhatsappExecutionService } from '../whatsapp/whatsapp-execution.service';
import { TransientNotificationError } from './notification-dispatch.errors';
import {
  NOTIFICATION_CHANNEL,
  NOTIFICATION_STATUS,
  RECIPIENT_TYPE,
} from './notification.constants';
import { AppError, ErrorCode } from '../../common/errors';
import { SEND_REFUSAL_REASON } from '../whatsapp/whatsapp.constants';
import { NotificationChannelFactory } from './channels/notification-channel.factory';
import {
  createMockRepository,
  createMockQueryBuilder,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';
const ID = 'notif-1';

/**
 * What the dispatcher does with a failure — the rules that keep a rule-driven
 * message from retrying forever, from reaching someone who must not be messaged,
 * and from being rerouted to a channel it was never written for.
 */
describe('NotificationDispatchService — failure handling and revalidation', () => {
  let service: NotificationDispatchService;
  let scheduled: MockRepository;
  let customers: MockRepository;
  let whatsapp: { sendTemplateMessage: jest.Mock };
  let emailProvider: { send: jest.Mock };

  const notification = (
    over: Record<string, unknown> = {},
    template: Record<string, unknown> = {},
  ) => ({
    id: ID,
    tenant: { id: TENANT },
    template: {
      id: 'tmpl-1',
      channel: NOTIFICATION_CHANNEL.WHATSAPP,
      provider_template_id: 'ptid',
      variables: {},
      ...template,
    },
    recipient_type: RECIPIENT_TYPE.CUSTOMER,
    recipient_id: 'cust-1',
    variables: {},
    ...over,
  });

  const customer = (over: Record<string, unknown> = {}) => ({
    id: 'cust-1',
    preferred_locale: null,
    phone: '+15551234567',
    email: 'patient@example.com',
    opted_out_at: null,
    ...over,
  });

  /** `scheduled.update` calls that wrote a terminal / skip outcome onto the row. */
  const rowUpdates = () =>
    scheduled.update.mock.calls
      .filter(([where]) => (where as { id?: string }).id === ID)
      .map(([, patch]) => patch as Record<string, unknown>);

  beforeEach(async () => {
    scheduled = createMockRepository();
    customers = createMockRepository();
    customers.findOne.mockResolvedValue(customer());
    whatsapp = { sendTemplateMessage: jest.fn() };
    emailProvider = {
      send: jest
        .fn()
        .mockResolvedValue({ success: true, providerRef: 'email-1' }),
    };
    const channelFactory = {
      resolve: jest.fn((channel?: string) => {
        if (channel === NOTIFICATION_CHANNEL.WHATSAPP)
          return { name: 'meta-whatsapp-cloud' };
        if (channel === NOTIFICATION_CHANNEL.EMAIL) return emailProvider;
        throw new Error(`no provider for channel "${channel ?? 'UNKNOWN'}"`);
      }),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationDispatchService,
        {
          provide: getRepositoryToken(ScheduledNotification),
          useValue: scheduled,
        },
        { provide: getRepositoryToken(Customer), useValue: customers },
        {
          provide: NotificationLogService,
          useValue: {
            record: jest.fn().mockResolvedValue(undefined),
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
          useValue: { get: jest.fn().mockReturnValue('en') },
        },
        { provide: NotificationChannelFactory, useValue: channelFactory },
      ],
    }).compile();
    service = moduleRef.get(NotificationDispatchService);
  });

  afterEach(() => jest.clearAllMocks());

  // ── D4: permanent vs transient Meta failures ──────────────────────────────

  describe('Meta failure classification (D4)', () => {
    it.each([131026, 131047, 132015, 132001, 100])(
      'Meta code %i is permanent: no retry, no throw, no re-schedule',
      async (code) => {
        scheduled.findOne.mockResolvedValueOnce(notification());
        whatsapp.sendTemplateMessage.mockResolvedValueOnce({
          status: 'FAILED',
          error: 'not deliverable',
          errorCode: code,
        });

        const res = await service.processScheduled(TENANT, ID);

        expect(res.status).toBe('failed_permanent');
        // Terminal FAILED — and never put back to SCHEDULED for another try.
        expect(
          rowUpdates().some((p) => p.status === NOTIFICATION_STATUS.SCHEDULED),
        ).toBe(false);
        expect(
          rowUpdates().some((p) => p.status === NOTIFICATION_STATUS.FAILED),
        ).toBe(true);
        expect(JSON.stringify(rowUpdates())).toContain('META_PERMANENT');
      },
    );

    it.each([130429, 131048, 131056, 131000])(
      'Meta code %i is transient: re-scheduled and thrown so the queue backs off',
      async (code) => {
        scheduled.findOne.mockResolvedValueOnce(notification());
        whatsapp.sendTemplateMessage.mockResolvedValueOnce({
          status: 'FAILED',
          error: 'slow down',
          errorCode: code,
        });

        await expect(
          service.processScheduled(TENANT, ID),
        ).rejects.toBeInstanceOf(TransientNotificationError);
        expect(
          rowUpdates().some((p) => p.status === NOTIFICATION_STATUS.SCHEDULED),
        ).toBe(true);
      },
    );

    it('an UNKNOWN Meta code stays transient — bounded by attempts and the DLQ, never dropped', async () => {
      scheduled.findOne.mockResolvedValueOnce(notification());
      whatsapp.sendTemplateMessage.mockResolvedValueOnce({
        status: 'FAILED',
        error: 'new thing',
        errorCode: 999999,
      });
      await expect(service.processScheduled(TENANT, ID)).rejects.toBeInstanceOf(
        TransientNotificationError,
      );
    });

    it('a provider failure with no code at all is transient (the previous behaviour)', async () => {
      scheduled.findOne.mockResolvedValueOnce(notification());
      whatsapp.sendTemplateMessage.mockResolvedValueOnce({
        status: 'FAILED',
        error: 'timeout',
      });
      await expect(service.processScheduled(TENANT, ID)).rejects.toBeInstanceOf(
        TransientNotificationError,
      );
    });
  });

  // ── D5: no unsafe fallback ────────────────────────────────────────────────

  describe('no unsafe fallback (D5)', () => {
    const refusal = (reason: string, message: string) =>
      new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message,
        publicContext: { reason },
      });

    it('missing MARKETING consent is a permanent skip and is NEVER rerouted to email', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({}, { content_en: 'Special offer — 20% off' }),
      );
      whatsapp.sendTemplateMessage.mockRejectedValueOnce(
        refusal(
          SEND_REFUSAL_REASON.NO_MARKETING_CONSENT,
          'no marketing consent',
        ),
      );

      const res = await service.processScheduled(TENANT, ID);

      expect(res.status).toBe('failed_permanent');
      expect(emailProvider.send).not.toHaveBeenCalled();
      expect(
        rowUpdates().some((p) => p.skip_reason === 'NO_MARKETING_CONSENT'),
      ).toBe(true);
    });

    it('an opt-out discovered at the send seam is never rerouted to email either', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({}, { content_en: 'hello' }),
      );
      whatsapp.sendTemplateMessage.mockRejectedValueOnce(
        refusal(SEND_REFUSAL_REASON.OPTED_OUT, 'opted out'),
      );
      const res = await service.processScheduled(TENANT, ID);
      expect(res.status).toBe('failed_permanent');
      expect(emailProvider.send).not.toHaveBeenCalled();
      expect(rowUpdates().some((p) => p.skip_reason === 'OPTED_OUT')).toBe(
        true,
      );
    });

    it('content blocked by the policy is not rerouted to email', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({}, { content_en: 'hello' }),
      );
      whatsapp.sendTemplateMessage.mockRejectedValueOnce(
        refusal(SEND_REFUSAL_REASON.CONTENT_POLICY, 'blocked'),
      );
      await service.processScheduled(TENANT, ID);
      expect(emailProvider.send).not.toHaveBeenCalled();
    });

    it('a WhatsApp-only template (no email body) does not fall back to an empty email', async () => {
      scheduled.findOne.mockResolvedValueOnce(notification()); // no content_ar / content_en
      whatsapp.sendTemplateMessage.mockRejectedValueOnce(
        new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'template paused',
        }),
      );

      const res = await service.processScheduled(TENANT, ID);

      expect(res.status).toBe('failed_permanent');
      expect(emailProvider.send).not.toHaveBeenCalled();
    });

    it('a permanent Meta failure does not email a WhatsApp-only template either', async () => {
      scheduled.findOne.mockResolvedValueOnce(notification());
      whatsapp.sendTemplateMessage.mockResolvedValueOnce({
        status: 'FAILED',
        error: 'undeliverable',
        errorCode: 131026,
      });
      await service.processScheduled(TENANT, ID);
      expect(emailProvider.send).not.toHaveBeenCalled();
    });

    it('still falls back to email when the template really has an email body', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({}, { content_en: 'hello' }),
      );
      whatsapp.sendTemplateMessage.mockRejectedValueOnce(
        new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'template paused',
        }),
      );
      const res = await service.processScheduled(TENANT, ID);
      expect(emailProvider.send).toHaveBeenCalled();
      expect(res).toEqual({ status: 'sent', providerRef: 'email-1' });
    });

    it('a recipient with no phone and a WhatsApp-only template is UNREACHABLE, not an empty email', async () => {
      customers.findOne.mockResolvedValueOnce(customer({ phone: '' }));
      scheduled.findOne.mockResolvedValueOnce(notification());

      const res = await service.processScheduled(TENANT, ID);

      expect(res.status).toBe('failed_permanent');
      expect(emailProvider.send).not.toHaveBeenCalled();
      expect(rowUpdates().some((p) => p.skip_reason === 'UNREACHABLE')).toBe(
        true,
      );
    });
  });

  // ── Revalidation against the appointment ──────────────────────────────────

  describe('appointment revalidation at send time', () => {
    const START = new Date('2026-11-01T10:00:00Z');
    const ref = (kind: string, epoch?: number) =>
      `rule:rule-1:${kind}:appt-1${epoch !== undefined ? `:${epoch}` : ''}`;

    const sendOk = () =>
      whatsapp.sendTemplateMessage.mockResolvedValueOnce({
        status: 'SENT',
        providerMessageId: 'wamid.1',
      });

    it('skips a reminder for an appointment that was CANCELLED after scheduling', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: ref('before', START.getTime()),
          appointment: { id: 'appt-1', status: 'CANCELLED', start_at: START },
        }),
      );
      const res = await service.processScheduled(TENANT, ID);
      expect(res).toMatchObject({
        status: 'noop',
        reason: 'appointment-changed',
      });
      expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
      expect(rowUpdates()).toContainEqual(
        expect.objectContaining({
          status: NOTIFICATION_STATUS.CANCELLED,
          skip_reason: 'APPOINTMENT_CHANGED',
        }),
      );
    });

    it('skips a reminder when the appointment MOVED (start no longer matches what was scheduled)', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: ref('before', START.getTime()),
          appointment: {
            id: 'appt-1',
            status: 'CONFIRMED',
            start_at: new Date(START.getTime() + 3_600_000),
          },
        }),
      );
      const res = await service.processScheduled(TENANT, ID);
      expect(res).toMatchObject({
        status: 'noop',
        reason: 'appointment-changed',
      });
      expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
    });

    it('sends a reminder whose appointment is unchanged', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: ref('before', START.getTime()),
          appointment: { id: 'appt-1', status: 'CONFIRMED', start_at: START },
        }),
      );
      sendOk();
      const res = await service.processScheduled(TENANT, ID);
      expect(res.status).toBe('sent');
    });

    it('skips a post-visit follow-up unless the visit is still COMPLETED', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: ref('completed'),
          appointment: { id: 'appt-1', status: 'CONFIRMED', start_at: START },
        }),
      );
      const res = await service.processScheduled(TENANT, ID);
      expect(res).toMatchObject({
        status: 'noop',
        reason: 'appointment-changed',
      });

      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: ref('completed'),
          appointment: { id: 'appt-1', status: 'COMPLETED', start_at: START },
        }),
      );
      sendOk();
      const ok = await service.processScheduled(TENANT, ID);
      expect(ok.status).toBe('sent');
    });

    it('skips a delayed confirmation for a booking cancelled in the meantime', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: ref('confirmed'),
          appointment: { id: 'appt-1', status: 'CANCELLED', start_at: START },
        }),
      );
      const res = await service.processScheduled(TENANT, ID);
      expect(res).toMatchObject({ status: 'noop' });
      expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
    });

    it('does not judge rows that are not appointment-driven (workflow, manual)', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: 'workflow-action:run-1:0',
          appointment: { id: 'appt-1', status: 'CANCELLED', start_at: START },
        }),
      );
      sendOk();
      const res = await service.processScheduled(TENANT, ID);
      expect(res.status).toBe('sent');
    });

    // Settings -> Reminders rows used to be sent whatever happened to the
    // appointment: their cancel/re-anchor ran only in an in-process listener.
    it('cancels a Settings reminder whose appointment was CANCELLED (listener missed it)', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: 'appointment-reminder:appt-1:1440',
          scheduled_at: new Date(START.getTime() - 1440 * 60_000),
          appointment: { id: 'appt-1', status: 'CANCELLED', start_at: START },
        }),
      );
      const res = await service.processScheduled(TENANT, ID);
      expect(res).toEqual({ status: 'noop', reason: 'appointment-changed' });
      expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
      expect(rowUpdates()).toContainEqual(
        expect.objectContaining({
          status: NOTIFICATION_STATUS.CANCELLED,
          skip_reason: 'APPOINTMENT_CHANGED',
        }),
      );
    });

    it('re-anchors a Settings reminder whose appointment MOVED later, instead of sending early', async () => {
      // Fixed instant, 13:00 Riyadh: a day before is inside 09:00–21:00, so
      // quiet hours (gap 10) leave the re-anchored time unchanged.
      const newStart = new Date('2030-01-10T10:00:00.000Z');
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: 'appointment-reminder:appt-1:1440',
          // computed from the OLD time (now-ish), never moved by the listener
          scheduled_at: new Date(Date.now() - 1000),
          appointment: { id: 'appt-1', status: 'CONFIRMED', start_at: newStart },
        }),
      );
      const res = await service.processScheduled(TENANT, ID);
      expect(res.status).toBe('not_due');
      expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
      expect(rowUpdates()).toContainEqual(
        expect.objectContaining({
          status: NOTIFICATION_STATUS.SCHEDULED,
          scheduled_at: new Date(newStart.getTime() - 1440 * 60_000),
        }),
      );
    });

    // Gap 10: rows are scheduled at the quiet-hours time; the send-time check
    // must agree with the scheduler, or it would move them back to the night.
    it('sends a Settings reminder sitting at its quiet-hours time (not moved back to the raw time)', async () => {
      // 08:00 Riyadh visit; 1 h before (07:00) was moved to 20:59 the evening before.
      const start = new Date('2030-01-10T05:00:00.000Z');
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: 'appointment-reminder:appt-1:60',
          scheduled_at: new Date('2030-01-09T17:59:00.000Z'),
          appointment: { id: 'appt-1', status: 'CONFIRMED', start_at: start },
        }),
      );
      sendOk();
      expect((await service.processScheduled(TENANT, ID)).status).toBe('sent');
      expect(rowUpdates()).not.toContainEqual(
        expect.objectContaining({ status: NOTIFICATION_STATUS.SCHEDULED }),
      );
    });

    it("re-anchors a moved appointment's reminder to the quiet-hours time, not into the night", async () => {
      // Moved to 08:00 Riyadh; the 1 h reminder belongs at 20:59 the evening before.
      const newStart = new Date('2030-01-10T05:00:00.000Z');
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: 'appointment-reminder:appt-1:60',
          scheduled_at: new Date(Date.now() - 1000),
          appointment: { id: 'appt-1', status: 'CONFIRMED', start_at: newStart },
        }),
      );
      const res = await service.processScheduled(TENANT, ID);
      expect(res.status).toBe('not_due');
      expect(rowUpdates()).toContainEqual(
        expect.objectContaining({
          status: NOTIFICATION_STATUS.SCHEDULED,
          scheduled_at: new Date('2030-01-09T17:59:00.000Z'),
        }),
      );
    });

    it('sends a Settings reminder that still matches its appointment', async () => {
      const start = new Date(Date.now() + 24 * 3600_000 + 5_000);
      scheduled.findOne.mockResolvedValueOnce(
        notification({
          source_ref: 'appointment-reminder:appt-1:1440',
          scheduled_at: new Date(start.getTime() - 1440 * 60_000),
          appointment: { id: 'appt-1', status: 'CONFIRMED', start_at: start },
        }),
      );
      sendOk();
      expect((await service.processScheduled(TENANT, ID)).status).toBe('sent');
    });
  });

  describe('send-time guards added by the messaging audit', () => {
    const sendOk = () =>
      whatsapp.sendTemplateMessage.mockResolvedValueOnce({
        status: 'SENT',
        providerMessageId: 'wamid.1',
      });

    it('a deactivated message template is not sent (row CANCELLED, TEMPLATE_INACTIVE)', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({}, { is_active: false }),
      );
      const res = await service.processScheduled(TENANT, ID);
      expect(res).toEqual({ status: 'noop', reason: 'template-inactive' });
      expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
      expect(rowUpdates()).toContainEqual(
        expect.objectContaining({ skip_reason: 'TEMPLATE_INACTIVE' }),
      );
    });

    it('an AMBIGUOUS WhatsApp outcome is parked SEND_UNCERTAIN: no retry, no email', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({}, { content_en: 'has an email body' }),
      );
      whatsapp.sendTemplateMessage.mockResolvedValueOnce({
        status: 'FAILED',
        error: 'Meta API timeout',
        ambiguous: true,
      });
      const res = await service.processScheduled(TENANT, ID);
      expect(res.status).toBe('uncertain');
      expect(emailProvider.send).not.toHaveBeenCalled();
      const updates = rowUpdates();
      expect(updates).toContainEqual(
        expect.objectContaining({
          status: NOTIFICATION_STATUS.SEND_UNCERTAIN,
        }),
      );
      // never re-opened for another automatic attempt
      expect(updates.some((u) => u.send_attempted === false)).toBe(false);
      expect(
        updates.some((u) => u.status === NOTIFICATION_STATUS.SCHEDULED),
      ).toBe(false);
    });

    it('a CERTAIN network failure (no ambiguity) is still a transient retry', async () => {
      scheduled.findOne.mockResolvedValueOnce(notification());
      whatsapp.sendTemplateMessage.mockResolvedValueOnce({
        status: 'FAILED',
        error: 'fetch failed',
        ambiguous: false,
      });
      await expect(
        service.processScheduled(TENANT, ID),
      ).rejects.toBeInstanceOf(TransientNotificationError);
    });

    it('a job that fires before scheduled_at is re-delayed, not sent', async () => {
      const qb = createMockQueryBuilder();
      qb.execute.mockResolvedValue({ affected: 0 });
      scheduled.createQueryBuilder.mockReturnValueOnce(qb);
      const later = new Date(Date.now() + 10 * 60_000);
      scheduled.findOne.mockResolvedValueOnce({
        id: ID,
        status: NOTIFICATION_STATUS.SCHEDULED,
        scheduled_at: later,
      });
      const res = await service.processScheduled(TENANT, ID);
      expect(res.status).toBe('not_due');
      expect(
        (res as { retryAfterMs: number }).retryAfterMs,
      ).toBeGreaterThan(9 * 60_000);
      expect(qb.andWhere).toHaveBeenCalledWith(
        'scheduled_at <= :dueBy',
        expect.objectContaining({ dueBy: expect.any(Date) }),
      );
      expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
      sendOk.length; // keep helper referenced
    });

    it.each([190, 10, 200, 131030, 132018])(
      'Meta code %i is permanent (reconnect/fix, not retry)',
      async (code) => {
        scheduled.findOne.mockResolvedValueOnce(notification());
        whatsapp.sendTemplateMessage.mockResolvedValueOnce({
          status: 'FAILED',
          error: 'nope',
          errorCode: code,
        });
        expect((await service.processScheduled(TENANT, ID)).status).toBe(
          'failed_permanent',
        );
      },
    );
  });

  it('keeps the at-most-once claim: a row already claimed is a no-op', async () => {
    const qb = createMockQueryBuilder();
    qb.execute.mockResolvedValue({ affected: 0 });
    scheduled.createQueryBuilder.mockReturnValueOnce(qb);
    const res = await service.processScheduled(TENANT, ID);
    expect(res).toEqual({
      status: 'noop',
      reason: 'already-claimed-or-terminal',
    });
    expect(whatsapp.sendTemplateMessage).not.toHaveBeenCalled();
  });
});
