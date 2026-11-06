import 'reflect-metadata';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { NotificationTemplateService } from './notification-template.service';
import { NotificationRuleService } from './notification-rule.service';
import { NotificationVariableResolver } from './notification-variable-resolver.service';
import { NotificationEventListener } from './notification-event.listener';
import { NotificationSchedulerService } from './notification-scheduler.service';
import { PatientActionLinkService } from '../patient-actions/patient-action-link.service';
import { ConfigService } from '@nestjs/config';
import { NotificationTemplate } from '../../entities/Notifications/NotificationTemplate';
import { NotificationRule } from '../../entities/Notifications/NotificationRule';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { WhatsappTemplateService } from '../whatsapp/whatsapp-template.service';
import { CreateNotificationRuleDto } from './dto/create-notification-rule.dto';
import { UpdateNotificationRuleDto } from './dto/update-notification-rule.dto';
import { UpdateNotificationTemplateDto } from './dto/update-notification-template.dto';
import { classifyMetaFailure } from './meta-error-classification';
import { neverReachedMeta } from '../whatsapp/providers/meta-whatsapp.provider';
import {
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

/**
 * Regression tests for the findings of the 2026-11-06 messaging-lifecycle audit
 * (docs/quality/MESSAGING-LIFECYCLE-AUDIT-2026-11-06.md). Each block names the
 * finding it pins.
 */
const TENANT = 't1';

describe('MSG-01 — "None" really unlinks (null, never undefined)', () => {
  let templates: MockRepository;
  let rules: MockRepository;
  let templateService: NotificationTemplateService;
  let ruleService: NotificationRuleService;

  beforeEach(async () => {
    templates = createMockRepository();
    rules = createMockRepository();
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
        { provide: WhatsappTemplateService, useValue: { findOne: jest.fn() } },
      ],
    }).compile();
    templateService = moduleRef.get(NotificationTemplateService);
    ruleService = moduleRef.get(NotificationRuleService);
    templates.save.mockImplementation(async (t: unknown) => t);
    rules.save.mockImplementation(async (r: unknown) => r);
  });

  it('a template update with providerTemplateId(+Ar)=null writes NULL to both columns', async () => {
    templates.findOne.mockResolvedValueOnce({
      id: 'nt-1',
      provider_template_id: 'wa-en',
      provider_template_id_ar: 'wa-ar',
    });
    const saved = (await templateService.update(TENANT, 'nt-1', {
      providerTemplateId: null,
      providerTemplateIdAr: null,
    })) as NotificationTemplate;
    expect(saved.provider_template_id).toBeNull();
    expect(saved.provider_template_id_ar).toBeNull();
  });

  it('an omitted key leaves the link untouched', async () => {
    templates.findOne.mockResolvedValueOnce({
      id: 'nt-1',
      provider_template_id: 'wa-en',
    });
    const saved = (await templateService.update(TENANT, 'nt-1', {
      name: 'renamed',
    })) as NotificationTemplate;
    expect(saved.provider_template_id).toBe('wa-en');
  });

  it('a rule update with templateId=null writes a NULL relation', async () => {
    rules.findOne.mockResolvedValueOnce({
      id: 'r-1',
      template: { id: 'nt-1' },
      is_active: true,
    });
    const saved = (await ruleService.update(TENANT, 'r-1', {
      templateId: null,
    })) as NotificationRule;
    expect(saved.template).toBeNull();
  });

  it('the update DTOs accept null and still refuse a non-uuid', async () => {
    const ok = plainToInstance(UpdateNotificationTemplateDto, {
      providerTemplateId: null,
      providerTemplateIdAr: null,
    });
    expect(await validate(ok)).toHaveLength(0);
    const bad = plainToInstance(UpdateNotificationTemplateDto, {
      providerTemplateId: 'not-a-uuid',
    });
    expect(await validate(bad)).not.toHaveLength(0);
    const rule = plainToInstance(UpdateNotificationRuleDto, {
      templateId: null,
    });
    expect(await validate(rule)).toHaveLength(0);
  });
});

describe('MSG-07 — a rule can only use a trigger that can reach a patient', () => {
  it.each([
    'appointment.created',
    'appointment.confirmed',
    'appointment.reminder',
    'payment.succeeded',
  ])('accepts %s', async (triggerEvent) => {
    const dto = plainToInstance(CreateNotificationRuleDto, { triggerEvent });
    expect(await validate(dto)).toHaveLength(0);
  });

  it.each([
    'subscription.activated', // TENANT recipient: refused at every send
    'handover.requested', // USER recipient: refused at every send
    'appointment.missed', // never emitted
    'payment.due', // never emitted
    'anything',
  ])('refuses %s', async (triggerEvent) => {
    const dto = plainToInstance(CreateNotificationRuleDto, { triggerEvent });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toContain('triggerEvent');
  });

  it('an update that does not touch the trigger is still valid', async () => {
    const dto = plainToInstance(UpdateNotificationRuleDto, {
      delayMinutes: 30,
    });
    expect(await validate(dto)).toHaveLength(0);
  });
});

describe('MSG-03 — email bodies get their placeholders filled', () => {
  let resolver: NotificationVariableResolver;
  let appointments: MockRepository;
  let tenants: MockRepository;
  const customer = { id: 'cust-1', full_name: 'Sara  Ali' };

  beforeEach(async () => {
    appointments = createMockRepository();
    tenants = createMockRepository();
    const moduleRef = await Test.createTestingModule({
      providers: [
        NotificationVariableResolver,
        { provide: getRepositoryToken(Appointment), useValue: appointments },
        { provide: getRepositoryToken(Tenant), useValue: tenants },
      ],
    }).compile();
    resolver = moduleRef.get(NotificationVariableResolver);
  });

  it('fills the legacy camelCase names, the source keys and the issued links', async () => {
    tenants.findOne.mockResolvedValue({ id: TENANT, name: 'Nour Clinic' });
    appointments.findOne.mockResolvedValue({
      id: 'appt-1',
      start_at: new Date('2026-11-20T07:30:00Z'),
      booked_timezone: 'Asia/Riyadh',
      customer: { id: 'cust-1' },
      branch: { name: 'North' },
      staff: { user: { full_name: 'Dr. Omar' } },
    });
    const res = await resolver.renderText(
      TENANT,
      'Hi {{customerName}} ({{patient_first_name}}), {{clinic_name}} on {{appointment_date}} at {{time}} with {{doctorName}}. Cancel: {cancelUrl}',
      {
        customer,
        appointmentId: 'appt-1',
        supplied: {
          cancelUrl: 'https://app.test/appointment-action/SECRET123456789012',
        },
        language: 'en',
      },
    );
    expect(res.unresolved).toEqual([]);
    expect(res.text).toBe(
      'Hi Sara Ali (Sara), Nour Clinic on Friday, 20 November 2026 at 10:30 am with Dr. Omar. Cancel: https://app.test/appointment-action/SECRET123456789012',
    );
  });

  it('reports a {{placeholder}} it cannot fill (the email is then blocked)', async () => {
    const res = await resolver.renderText(
      TENANT,
      'Hi {{customerName}}, {{unknown_thing}}',
      {
        customer,
        supplied: {},
        language: 'en',
      },
    );
    expect(res.unresolved).toEqual(['unknown_thing']);
  });

  it('a date placeholder without an appointment is unresolved, never blank', async () => {
    const res = await resolver.renderText(TENANT, 'On {{appointment_date}}', {
      customer,
      supplied: {},
      language: 'ar',
    });
    expect(res.unresolved).toEqual(['appointment_date']);
  });

  it("another patient's appointment is treated as no appointment", async () => {
    appointments.findOne.mockResolvedValue({
      id: 'appt-1',
      start_at: new Date(),
      customer: { id: 'someone-else' },
    });
    const res = await resolver.renderText(TENANT, 'On {{date}}', {
      customer,
      appointmentId: 'appt-1',
      supplied: {},
      language: 'en',
    });
    expect(res.unresolved).toEqual(['date']);
  });

  it('leaves an unknown single-brace word alone (ordinary text)', async () => {
    const res = await resolver.renderText(TENANT, 'Bring your {documents}.', {
      customer,
      supplied: {},
      language: 'en',
    });
    expect(res).toEqual({ text: 'Bring your {documents}.', unresolved: [] });
  });

  it('plain text without placeholders costs no query', async () => {
    const res = await resolver.renderText(TENANT, 'See you soon', {
      customer,
      supplied: {},
      language: 'en',
    });
    expect(res.text).toBe('See you soon');
    expect(appointments.findOne).not.toHaveBeenCalled();
    expect(tenants.findOne).not.toHaveBeenCalled();
  });
});

describe('MSG-06/MSG-09 — listener: inactive templates and payment idempotency', () => {
  const build = async (rule: Record<string, unknown>) => {
    const rules = { findActiveByTrigger: jest.fn().mockResolvedValue([rule]) };
    const scheduler = { schedule: jest.fn().mockResolvedValue({}) };
    const moduleRef = await Test.createTestingModule({
      providers: [
        NotificationEventListener,
        { provide: NotificationRuleService, useValue: rules },
        { provide: NotificationSchedulerService, useValue: scheduler },
        {
          provide: getRepositoryToken(Appointment),
          useValue: createMockRepository(),
        },
        { provide: PatientActionLinkService, useValue: { issue: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn() } },
      ],
    }).compile();
    return { listener: moduleRef.get(NotificationEventListener), scheduler };
  };

  it('skips a rule whose message template was deactivated', async () => {
    const { listener, scheduler } = await build({
      id: 'r1',
      anchor: 'AFTER_EVENT',
      delay_minutes: 0,
      template: { id: 'nt-1', is_active: false },
    });
    await listener.onPaymentSucceeded({
      tenantId: TENANT,
      paymentId: 'pay-1',
      customerId: 'cust-1',
    } as never);
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  it('keys a payment-triggered row by its payment, so a re-emitted event cannot send twice', async () => {
    const { listener, scheduler } = await build({
      id: 'r1',
      anchor: 'AFTER_EVENT',
      delay_minutes: 0,
      template: { id: 'nt-1', is_active: true },
    });
    await listener.onPaymentSucceeded({
      tenantId: TENANT,
      paymentId: 'pay-1',
      customerId: 'cust-1',
    } as never);
    expect(scheduler.schedule).toHaveBeenCalledWith(
      TENANT,
      expect.objectContaining({ recipientId: 'cust-1' }),
      'rule:r1:payment.succeeded:pay-1',
      undefined,
      'r1',
    );
  });
});

describe('MSG-04/MSG-05 — classification of Meta failures', () => {
  it.each([190, 10, 200, 131030, 131031, 131042, 132018, 131026, 132015])(
    'code %i is permanent',
    (code) => expect(classifyMetaFailure(code)).toBe('permanent'),
  );
  it.each([130429, 131000, 131048, 131056, undefined, 999999])(
    'code %s is transient',
    (code) =>
      expect(classifyMetaFailure(code as number | undefined)).toBe('transient'),
  );
  it('only a connection that was never made counts as "never reached Meta"', () => {
    expect(neverReachedMeta({ cause: { code: 'ECONNREFUSED' } })).toBe(true);
    expect(neverReachedMeta({ cause: { code: 'ENOTFOUND' } })).toBe(true);
    expect(neverReachedMeta({ name: 'AbortError' })).toBe(false);
    expect(neverReachedMeta({ cause: { code: 'ECONNRESET' } })).toBe(false);
    expect(neverReachedMeta(new Error('weird'))).toBe(false);
  });
});
