import 'reflect-metadata';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { NotificationTemplateService } from './notification-template.service';
import { NotificationRuleService } from './notification-rule.service';
import { NotificationLogService } from './notification-log.service';
import { NotificationDeliveryService } from './notification-delivery.service';
import { NotificationTemplate } from '../../entities/Notifications/NotificationTemplate';
import { NotificationRule } from '../../entities/Notifications/NotificationRule';
import { NotificationLog } from '../../entities/Notifications/NotificationLog';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { WhatsappTemplateService } from '../whatsapp/whatsapp-template.service';
import {
  appointmentAcceptsLinks,
  assertTriggerCanCarryLinks,
  LINK_CAPABLE_TRIGGERS,
  linksInText,
  linksInWhatsappTemplate,
  triggerOfRow,
  triggerSupportsLinks,
} from './notification-link-policy';
import { SUPPORTED_RULE_TRIGGERS } from './dto/create-notification-rule.dto';
import {
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

/**
 * Round 2 of the 2026-11-06 messaging audit
 * (docs/quality/MESSAGING-LIFECYCLE-AUDIT-2026-11-06.md §12): one log row per
 * attempt with its receipts (MSG-11), cancel / reschedule links per trigger
 * (MSG-12). Each block names what it pins.
 */
const TENANT = 't1';

const waWith = (mapping: Record<string, string>, body = 'Hi {{1}} {{2}}') => ({
  id: 'wa-1',
  components: { components: [{ type: 'BODY', text: body }] },
  variable_mapping: mapping,
});

describe('MSG-12 — link policy (which messages may carry a cancel / reschedule link)', () => {
  it('only appointment messages about a still-changeable booking are link-capable', () => {
    expect([...LINK_CAPABLE_TRIGGERS].sort()).toEqual(
      [
        'appointment.confirmed',
        'appointment.created',
        'appointment.reminder',
        'appointment.rescheduled',
      ].sort(),
    );
    const notCapable = SUPPORTED_RULE_TRIGGERS.filter(
      (t) => !triggerSupportsLinks(t),
    );
    expect(notCapable.sort()).toEqual(
      [
        'appointment.cancelled',
        'appointment.completed',
        'appointment.in_progress',
        'appointment.no_show',
        'payment.failed',
        'payment.refunded',
        'payment.succeeded',
      ].sort(),
    );
    // Every link-capable trigger is one a rule can actually use.
    for (const t of LINK_CAPABLE_TRIGGERS)
      expect(SUPPORTED_RULE_TRIGGERS).toContain(t);
  });

  it('reads the trigger of a row from its rule, or a Settings reminder key', () => {
    expect(
      triggerOfRow({
        notification_rule: { trigger_event: 'appointment.cancelled' },
      }),
    ).toBe('appointment.cancelled');
    expect(triggerOfRow({ source_ref: 'appointment-reminder:a:60' })).toBe(
      'appointment.reminder',
    );
    expect(triggerOfRow({ source_ref: 'workflow-action:r:1' })).toBeNull();
  });

  it('finds links in email text, both spellings, ignoring unrelated braces', () => {
    expect(
      linksInText('Cancel: {cancelUrl} or {{ reschedule_url }} — {note}'),
    ).toEqual(new Set(['cancelUrl', 'rescheduleUrl']));
    expect(linksInText('Hello {{patient_name}}')).toEqual(new Set());
    expect(linksInText(undefined)).toEqual(new Set());
  });

  it('finds links in a WhatsApp template: bound body placeholders and the link button token', () => {
    expect(
      linksInWhatsappTemplate(waWith({ 1: 'patient_name', 2: 'cancel_url' })),
    ).toEqual(new Set(['cancelUrl']));
    const withButton = {
      components: {
        components: [
          { type: 'BODY', text: 'Hi {{1}}' },
          {
            type: 'BUTTONS',
            buttons: [
              {
                type: 'URL',
                text: 'Change',
                url: 'https://x/appointment-action/{{1}}',
              },
            ],
          },
        ],
      },
      variable_mapping: { 1: 'patient_name', button_0: 'reschedule_token' },
    };
    expect(linksInWhatsappTemplate(withButton)).toEqual(
      new Set(['rescheduleUrl']),
    );
    // A mapping for a placeholder the body does not declare asks for nothing.
    expect(
      linksInWhatsappTemplate(
        waWith({ 1: 'patient_name', 9: 'cancel_url' }, 'Hi {{1}}'),
      ),
    ).toEqual(new Set());
  });

  it('an appointment accepts links only while it can still be changed', () => {
    const future = new Date(Date.now() + 3600_000);
    expect(
      appointmentAcceptsLinks({ status: 'CONFIRMED', start_at: future }),
    ).toBe(true);
    expect(
      appointmentAcceptsLinks({ status: 'PENDING_PAYMENT', start_at: future }),
    ).toBe(true);
    for (const status of ['CANCELLED', 'COMPLETED', 'NO_SHOW', 'IN_PROGRESS'])
      expect(appointmentAcceptsLinks({ status, start_at: future })).toBe(false);
    expect(
      appointmentAcceptsLinks({
        status: 'CONFIRMED',
        start_at: new Date(Date.now() - 1000),
      }),
    ).toBe(false);
  });

  it('assertTriggerCanCarryLinks names the link, the trigger and the allowed triggers', () => {
    expect(() =>
      assertTriggerCanCarryLinks(
        'appointment.cancelled',
        new Set(['cancelUrl']),
      ),
    ).toThrow(/cancel link.*appointment\.cancelled.*appointment\.confirmed/s);
    expect(() =>
      assertTriggerCanCarryLinks(
        'appointment.confirmed',
        new Set(['cancelUrl']),
      ),
    ).not.toThrow();
    expect(() =>
      assertTriggerCanCarryLinks('payment.succeeded', new Set()),
    ).not.toThrow();
  });
});

describe('MSG-12 — a rule cannot pair a link with a trigger that has none', () => {
  let templates: MockRepository;
  let rules: MockRepository;
  let wa: { findOne: jest.Mock };
  let ruleService: NotificationRuleService;
  let templateService: NotificationTemplateService;

  beforeEach(async () => {
    templates = createMockRepository();
    rules = createMockRepository();
    wa = {
      findOne: jest
        .fn()
        .mockResolvedValue(waWith({ 1: 'patient_name', 2: 'cancel_url' })),
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationTemplateService,
        NotificationRuleService,
        {
          provide: getRepositoryToken(NotificationTemplate),
          useValue: templates,
        },
        { provide: getRepositoryToken(NotificationRule), useValue: rules },
        {
          provide: getRepositoryToken(ScheduledNotification),
          useValue: createMockRepository(),
        },
        { provide: WhatsappTemplateService, useValue: wa },
      ],
    }).compile();
    ruleService = moduleRef.get(NotificationRuleService);
    templateService = moduleRef.get(NotificationTemplateService);
    templates.exists.mockResolvedValue(true);
    templates.save.mockImplementation(async (t: unknown) => t);
    rules.save.mockImplementation(async (r: unknown) => r);
    rules.create.mockImplementation((r: unknown) => r);
  });

  const linkTemplate = { id: 'nt-1', provider_template_id: 'wa-1' };

  it('create: a cancel-link template on "appointment.cancelled" is refused (422), nothing saved', async () => {
    templates.findOne.mockResolvedValue(linkTemplate);
    await expect(
      ruleService.create(TENANT, {
        triggerEvent: 'appointment.cancelled',
        templateId: 'nt-1',
      } as never),
    ).rejects.toMatchObject({
      publicContext: expect.objectContaining({
        reason: 'LINK_NOT_SUPPORTED_FOR_TRIGGER',
      }),
    });
    expect(rules.save).not.toHaveBeenCalled();
    // The WhatsApp template is read tenant-scoped.
    expect(wa.findOne).toHaveBeenCalledWith(TENANT, 'wa-1');
  });

  it('create: the same template on "appointment.confirmed" is accepted', async () => {
    templates.findOne.mockResolvedValue(linkTemplate);
    await expect(
      ruleService.create(TENANT, {
        triggerEvent: 'appointment.confirmed',
        templateId: 'nt-1',
      } as never),
    ).resolves.toBeDefined();
    expect(rules.save).toHaveBeenCalled();
  });

  it('create: an email body with {cancelUrl} on a payment rule is refused', async () => {
    templates.findOne.mockResolvedValue({
      id: 'nt-2',
      content_en: 'Paid. Cancel: {cancelUrl}',
    });
    await expect(
      ruleService.create(TENANT, {
        triggerEvent: 'payment.succeeded',
        templateId: 'nt-2',
      } as never),
    ).rejects.toThrow(/cancel link/);
  });

  it('update: moving a link rule to a trigger without links is refused', async () => {
    rules.findOne.mockResolvedValue({
      id: 'r1',
      trigger_event: 'appointment.confirmed',
      template: { id: 'nt-1' },
    });
    templates.findOne.mockResolvedValue(linkTemplate);
    await expect(
      ruleService.update(TENANT, 'r1', {
        triggerEvent: 'appointment.completed',
      } as never),
    ).rejects.toThrow(/appointment\.completed/);
    expect(rules.save).not.toHaveBeenCalled();
  });

  it('template update: adding a link to a template used by a "cancelled" rule is refused', async () => {
    templates.findOne.mockResolvedValue({ id: 'nt-3', content_en: 'Sorry' });
    rules.find.mockResolvedValue([
      { id: 'r9', trigger_event: 'appointment.cancelled' },
    ]);
    await expect(
      templateService.update(TENANT, 'nt-3', {
        contentEn: 'Rebook: {rescheduleUrl}',
      } as never),
    ).rejects.toThrow(/reschedule link/);
    expect(templates.save).not.toHaveBeenCalled();
    expect(rules.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { template: { id: 'nt-3' }, tenant: { id: TENANT } },
      }),
    );
  });

  it('template update without links never queries the rules', async () => {
    templates.findOne.mockResolvedValue({ id: 'nt-4', content_en: 'Hi' });
    await templateService.update(TENANT, 'nt-4', {
      contentEn: 'Hello {{patient_name}}',
    } as never);
    expect(rules.find).not.toHaveBeenCalled();
    expect(templates.save).toHaveBeenCalled();
  });
});

describe('MSG-11 — NotificationLogService: one row per attempt, history by notification', () => {
  let repo: MockRepository;
  let service: NotificationLogService;

  beforeEach(async () => {
    repo = createMockRepository();
    const moduleRef = await Test.createTestingModule({
      providers: [
        NotificationLogService,
        { provide: getRepositoryToken(NotificationLog), useValue: repo },
      ],
    }).compile();
    service = moduleRef.get(NotificationLogService);
    repo.create.mockImplementation((x: unknown) => x);
    repo.save.mockImplementation(async (x: unknown) => x);
  });

  it('record() stores the notification and its message template', async () => {
    await service.record(TENANT, {
      status: 'SENT',
      scheduledNotificationId: 'sn-1',
      notificationTemplateId: 'nt-1',
    });
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduled_notification_id: 'sn-1',
        notification_template_id: 'nt-1',
      }),
    );
  });

  it('completeAttempt() updates THAT row only, tenant-scoped, scrubbing the error', async () => {
    repo.update.mockResolvedValue({ affected: 1 });
    const ok = await service.completeAttempt(TENANT, 'log-1', {
      scheduledNotificationId: 'sn-1',
      status: 'SEND_UNCERTAIN',
      errorMessage: 'timeout to +966500000001',
    });
    expect(ok).toBe(true);
    const [where, set] = repo.update.mock.calls[0];
    expect(where).toEqual({ id: 'log-1', tenant: { id: TENANT } });
    expect(set).toMatchObject({
      scheduled_notification_id: 'sn-1',
      status: 'SEND_UNCERTAIN',
    });
    expect(set.error_message).not.toContain('966500000001');
  });

  it("completeAttempt() reports a missing row (another clinic's or deleted) so the caller inserts", async () => {
    repo.update.mockResolvedValue({ affected: 0 });
    await expect(
      service.completeAttempt(TENANT, 'log-x', {
        scheduledNotificationId: 'sn-1',
      }),
    ).resolves.toBe(false);
  });

  it('findAll(templateId) matches the sent template OR the message template; scheduledNotificationId lists its history', async () => {
    repo.findAndCount.mockResolvedValue([[], 0]);
    await service.findAll(TENANT, {
      templateId: 'nt-1',
      page: 1,
      limit: 20,
    } as never);
    expect(repo.findAndCount.mock.calls[0][0].where).toEqual([
      { tenant: { id: TENANT }, template_id: 'nt-1' },
      { tenant: { id: TENANT }, notification_template_id: 'nt-1' },
    ]);
    await service.findAll(TENANT, {
      scheduledNotificationId: 'sn-1',
      page: 1,
      limit: 20,
    } as never);
    expect(repo.findAndCount.mock.calls[1][0].where).toEqual({
      tenant: { id: TENANT },
      scheduled_notification_id: 'sn-1',
    });
  });
});

describe('MSG-11 — delivery receipts land on the attempt row too, forward-only', () => {
  let scheduled: MockRepository;
  let logs: MockRepository;
  let service: NotificationDeliveryService;

  beforeEach(async () => {
    scheduled = createMockRepository();
    logs = createMockRepository();
    scheduled.update.mockResolvedValue({ affected: 0 });
    scheduled.exists.mockResolvedValue(false);
    logs.update.mockResolvedValue({ affected: 1 });
    const moduleRef = await Test.createTestingModule({
      providers: [
        NotificationDeliveryService,
        {
          provide: getRepositoryToken(ScheduledNotification),
          useValue: scheduled,
        },
        { provide: getRepositoryToken(NotificationLog), useValue: logs },
      ],
    }).compile();
    service = moduleRef.get(NotificationDeliveryService);
  });

  it('an ad-hoc send (no scheduled row) still gets its receipt — tenant-scoped', async () => {
    await expect(
      service.recordDelivery('wamid.1', 'DELIVERED', { tenantId: TENANT }),
    ).resolves.toEqual({ updated: true, delivery: 'DELIVERED' });
    for (const [where, set] of logs.update.mock.calls) {
      expect(where).toMatchObject({
        provider_ref: 'wamid.1',
        tenant: { id: TENANT },
      });
      expect(set).toMatchObject({
        delivery_status: 'DELIVERED',
        delivered_at: expect.any(Date),
      });
    }
  });

  it('READ never moves a row backwards and keeps an earlier delivered time', async () => {
    await service.recordDelivery('wamid.1', 'READ', { tenantId: TENANT });
    const sets = logs.update.mock.calls.map((c) => c[1]);
    // Rows still NONE/ACCEPTED: delivered + read now. Rows already DELIVERED: read only.
    expect(sets).toContainEqual(
      expect.objectContaining({
        delivery_status: 'READ',
        delivered_at: expect.any(Date),
      }),
    );
    const deliveredRowUpdate = logs.update.mock.calls.find((c) =>
      JSON.stringify(c[0].delivery_status).includes('DELIVERED'),
    );
    expect(deliveredRowUpdate?.[1]).toEqual({
      delivery_status: 'READ',
      read_at: expect.any(Date),
    });
    // A READ row is never matched (no downgrade, no double apply).
    for (const [where] of logs.update.mock.calls)
      expect(JSON.stringify(where.delivery_status)).not.toContain('"READ"');
  });

  it("an async failure keeps Meta's reason in delivery_error, apart from the send-time error_message", async () => {
    await service.recordDelivery('wamid.1', 'FAILED', {
      tenantId: TENANT,
      errorCode: 131026,
      errorTitle: 'Message undeliverable',
    });
    const set = logs.update.mock.calls[0][1];
    expect(set).toEqual({
      delivery_status: 'FAILED',
      delivery_error: 'META_DELIVERY_FAILED 131026: Message undeliverable',
    });
    expect(set).not.toHaveProperty('error_message');
  });

  it('a failing log write never blocks the notification row update', async () => {
    logs.update.mockRejectedValue(new Error('db'));
    scheduled.update.mockResolvedValue({ affected: 1 });
    await expect(
      service.recordDelivery('wamid.1', 'DELIVERED', { tenantId: TENANT }),
    ).resolves.toEqual({ updated: true, delivery: 'DELIVERED' });
  });
});
