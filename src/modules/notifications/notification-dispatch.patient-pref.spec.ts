import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';

import { NotificationDispatchService } from './notification-dispatch.service';
import { NotificationLogService } from './notification-log.service';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { Customer } from '../../entities/CRM/Customer';
import { QueueService } from '../../queue/queue.service';
import { TenantRateLimiterService } from '../../queue/tenant-rate-limiter.service';
import { WhatsappExecutionService } from '../whatsapp/whatsapp-execution.service';
import { NOTIFICATION_CHANNEL, RECIPIENT_TYPE } from './notification.constants';
import { NotificationChannelFactory } from './channels/notification-channel.factory';
import { PatientPreferenceGate } from './patient-preference-gate.service';
import {
  createMockQueryBuilder,
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

/**
 * Spec 022 (T054) — a ZiyaraBooking patient who turned appointment reminders off is not sent them
 * (skip reason `PATIENT_PREF`), by any clinic holding a record linked to the account. Other messages
 * are not affected, and nothing is asked of the gate for them.
 */
describe('NotificationDispatchService — the patient’s own reminder switch', () => {
  const TENANT = 't1';
  const ID = 'notif-1';
  let service: NotificationDispatchService;
  let scheduled: MockRepository;
  let gate: { declinesReminders: jest.Mock; recallConsent: jest.Mock };
  let customerRow: Record<string, unknown>;

  const notification = (overrides: Record<string, unknown> = {}) => ({
    id: ID,
    tenant: { id: TENANT },
    template: {
      id: 'tmpl-1',
      channel: NOTIFICATION_CHANNEL.WHATSAPP,
      provider_template_id: 'ptid',
      variables: {},
      content_en: 'hello',
    },
    recipient_type: RECIPIENT_TYPE.CUSTOMER,
    recipient_id: 'cust-1',
    variables: {},
    ...overrides,
  });

  beforeEach(async () => {
    scheduled = createMockRepository();
    const customers = createMockRepository();
    customerRow = {
      id: 'cust-1',
      phone: '+15551234567',
      email: 'patient@example.com',
      opted_out_at: null,
      marketing_opt_in: false,
    };
    customers.findOne.mockImplementation(() => Promise.resolve(customerRow));
    gate = {
      declinesReminders: jest.fn().mockResolvedValue(true),
      recallConsent: jest.fn().mockResolvedValue('NONE'),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        NotificationDispatchService,
        {
          provide: getRepositoryToken(ScheduledNotification),
          useValue: scheduled,
        },
        { provide: getRepositoryToken(Customer), useValue: customers },
        {
          provide: NotificationLogService,
          useValue: { record: jest.fn(), purgeOlderThan: jest.fn() },
        },
        {
          provide: QueueService,
          useValue: { enqueueNotificationDispatchBulk: jest.fn() },
        },
        {
          provide: TenantRateLimiterService,
          // Refusing here stops a non-reminder before any send: enough to prove the gate let it pass.
          useValue: {
            consume: jest.fn().mockResolvedValue({
              allowed: false,
              reason: 'RATE',
              retryAfterMs: 1,
            }),
          },
        },
        {
          provide: WhatsappExecutionService,
          useValue: { sendTemplateMessage: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: { get: jest.fn().mockReturnValue('en') },
        },
        {
          provide: NotificationChannelFactory,
          useValue: {
            resolve: jest.fn(() => ({ name: 'meta-whatsapp-cloud' })),
          },
        },
        { provide: PatientPreferenceGate, useValue: gate },
      ],
    }).compile();
    service = moduleRef.get(NotificationDispatchService);
    const qb = createMockQueryBuilder();
    qb.execute.mockResolvedValue({ affected: 1 });
    scheduled.createQueryBuilder.mockReturnValue(qb);
  });

  it('skips the rule library’s 24-hour reminder with PATIENT_PREF', async () => {
    scheduled.findOne.mockResolvedValueOnce(
      notification({ notification_rule: { rule_key: 'reminder_24h' } }),
    );
    await service.processScheduled(TENANT, ID);
    expect(gate.declinesReminders).toHaveBeenCalledWith(TENANT, 'cust-1');
    expect(scheduled.update).toHaveBeenCalledWith(
      { id: ID },
      expect.objectContaining({ skip_reason: 'PATIENT_PREF' }),
    );
  });

  it('does not touch other messages (a booking confirmation goes on)', async () => {
    scheduled.findOne.mockResolvedValueOnce(
      notification({ notification_rule: { rule_key: 'booking_confirmation' } }),
    );
    const outcome = await service.processScheduled(TENANT, ID);
    expect(gate.declinesReminders).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: 'rate_limited' });
  });

  it('sends the reminder when the patient keeps reminders on', async () => {
    gate.declinesReminders.mockResolvedValueOnce(false);
    scheduled.findOne.mockResolvedValueOnce(
      notification({ notification_rule: { rule_key: 'reminder_24h' } }),
    );
    const outcome = await service.processScheduled(TENANT, ID);
    expect(outcome).toMatchObject({ status: 'rate_limited' });
    expect(scheduled.update).not.toHaveBeenCalledWith(
      { id: ID },
      expect.objectContaining({ skip_reason: 'PATIENT_PREF' }),
    );
  });

  describe('service recalls (T073)', () => {
    const recall = () =>
      notification({ notification_rule: { rule_key: 'service_recall' } });
    const skipped = (reason: string) =>
      expect(scheduled.update).toHaveBeenCalledWith(
        { id: ID },
        expect.objectContaining({ skip_reason: reason }),
      );

    it('an account that turned recalls off wins, even over the clinic’s consent', async () => {
      customerRow.marketing_opt_in = true;
      gate.recallConsent.mockResolvedValueOnce('DECLINED');
      scheduled.findOne.mockResolvedValueOnce(recall());
      await service.processScheduled(TENANT, ID);
      expect(gate.recallConsent).toHaveBeenCalledWith(TENANT, 'cust-1');
      skipped('PATIENT_PREF');
    });

    it('with no account preference it needs the clinic’s recorded consent', async () => {
      gate.recallConsent.mockResolvedValueOnce('NONE');
      scheduled.findOne.mockResolvedValueOnce(recall());
      await service.processScheduled(TENANT, ID);
      skipped('NO_CONSENT');
    });

    it('sends when the account turned recalls on, or the clinic has consent', async () => {
      gate.recallConsent.mockResolvedValueOnce('GRANTED');
      scheduled.findOne.mockResolvedValueOnce(recall());
      expect(await service.processScheduled(TENANT, ID)).toMatchObject({
        status: 'rate_limited',
      });

      customerRow.marketing_opt_in = true;
      gate.recallConsent.mockResolvedValueOnce('NONE');
      scheduled.findOne.mockResolvedValueOnce(recall());
      expect(await service.processScheduled(TENANT, ID)).toMatchObject({
        status: 'rate_limited',
      });
    });

    it('is not asked for other messages', async () => {
      scheduled.findOne.mockResolvedValueOnce(
        notification({ notification_rule: { rule_key: 'booking_confirmation' } }),
      );
      await service.processScheduled(TENANT, ID);
      expect(gate.recallConsent).not.toHaveBeenCalled();
    });
  });
});
