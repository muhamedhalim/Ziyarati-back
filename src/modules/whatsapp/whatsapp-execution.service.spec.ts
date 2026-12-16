import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { getRepositoryToken } from '@nestjs/typeorm';

import { WhatsappExecutionService } from './whatsapp-execution.service';
import { NotificationLog } from '../../entities/Notifications/NotificationLog';
import { WhatsappAccount } from '../../entities/WhatsApp/WhatsappAccount';
import { WhatsappContact } from '../../entities/WhatsApp/WhatsappContact';
import { Customer } from '../../entities/CRM/Customer';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { SubscriptionUsage } from '../../entities/SaaS-Core/SubscriptionUsage';
import { FeatureDefinition } from '../../entities/SaaS-Core/FeatureDefinition';
import { FeaturePlan } from '../../entities/SaaS-Core/FeaturePlan';
import { FeatureFlagSource } from '../../entities/SaaS-Core/FeatureFlag';
import { FeatureKey } from '../entitlements/feature-registry';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { BillingModeService } from '../subscription-billing/billing-mode.service';
import { FreeAccessOverrideService } from '../subscription-billing/free-access-override.service';
import { FeatureFlagService } from '../subscription-billing/feature-flag.service';
import { TenantUsageLimitOverrideService } from '../subscription-billing/tenant-usage-limit-override.service';
import { TenantEntitlementLedgerService } from '../subscription-billing/tenant-entitlement-ledger.service';
import { TenantMetricCreditsService } from '../subscription-billing/tenant-metric-credits.service';
import { SystemSettingService } from '../platform/system-setting.service';
import { WhatsappMessageRouter } from './routing/whatsapp-message.router';
import { WhatsappTemplateService } from './whatsapp-template.service';
import { WhatsappMessagingService } from './whatsapp-messaging.service';
import { QueueService } from '../../queue/queue.service';
import { UsageService } from '../subscription-billing/usage.service';
import { SubscriptionService } from '../subscription-billing/subscription.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { WHATSAPP_DELIVERY_STATUS } from './whatsapp.constants';
import { ErrorCode } from '../../common/errors';
import {
  createMockRepository,
  MockRepository,
  createMockQueryBuilder,
  createMockAccessCache,
  createMockAccessPolicyMode,
} from '../../../test/utils/mock-factories';
import { AccessCacheService } from '../subscription-billing/access-cache.service';
import { AccessPolicyModeService } from '../subscription-billing/access-policy-mode.service';
import { TenantTrialService } from '../subscription-billing/tenant-trial.service';

const TENANT = 't1';
const ACCOUNT = {
  id: 'acc-1',
  mode: 'REAL',
  phoneNumberId: 'pid-1',
  wabaId: 'waba-1',
  source: 'TENANT' as const,
};
const TEMPLATE = {
  id: 'tpl-1',
  name: 'welcome',
  language: 'en',
  waba_id: 'waba-1',
};

describe('WhatsappExecutionService', () => {
  let service: WhatsappExecutionService;
  let logs: MockRepository;
  let contacts: MockRepository;
  let customers: MockRepository;
  let router: { resolveForSend: jest.Mock };
  let templates: { getSendableTemplate: jest.Mock; refresh: jest.Mock };
  let messaging: { sendAdmittedTemplate: jest.Mock };
  let queue: { enqueueWhatsappSend: jest.Mock };
  let subscriptions: { assertBillableActionAllowed: jest.Mock };
  let usage: {
    assertWithinLimit: jest.Mock;
    increment: jest.Mock;
    incrementIfWithinLimit: jest.Mock;
    release: jest.Mock;
  };

  beforeEach(async () => {
    logs = createMockRepository();
    contacts = createMockRepository();
    customers = createMockRepository();
    logs.create.mockImplementation((v: object) => ({ ...v }));
    logs.save.mockImplementation(async (v: object) => ({ id: 'log-1', ...v }));

    router = { resolveForSend: jest.fn().mockResolvedValue(ACCOUNT) };
    templates = {
      getSendableTemplate: jest.fn().mockResolvedValue(TEMPLATE),
      refresh: jest.fn().mockResolvedValue(undefined),
    };
    messaging = {
      sendAdmittedTemplate: jest
        .fn()
        .mockResolvedValue({ success: true, providerMessageId: 'wamid.1' }),
    };
    queue = { enqueueWhatsappSend: jest.fn().mockResolvedValue(undefined) };
    usage = {
      assertWithinLimit: jest.fn().mockResolvedValue(undefined),
      increment: jest.fn().mockResolvedValue(undefined),
      incrementIfWithinLimit: jest
        .fn()
        .mockResolvedValue({ applied: true, used: 0, limit: 100 }),
      release: jest.fn().mockResolvedValue(undefined),
    };
    subscriptions = {
      assertBillableActionAllowed: jest.fn().mockResolvedValue(undefined),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        WhatsappExecutionService,
        { provide: getRepositoryToken(NotificationLog), useValue: logs },
        { provide: getRepositoryToken(WhatsappContact), useValue: contacts },
        { provide: getRepositoryToken(Customer), useValue: customers },
        { provide: WhatsappMessageRouter, useValue: router },
        { provide: WhatsappTemplateService, useValue: templates },
        { provide: WhatsappMessagingService, useValue: messaging },
        { provide: QueueService, useValue: queue },
        { provide: UsageService, useValue: usage },
        { provide: TenantContextService, useValue: new TenantContextService() },
        { provide: SubscriptionService, useValue: subscriptions },
      ],
    }).compile();
    service = moduleRef.get(WhatsappExecutionService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('sendTemplateMessage', () => {
    describe('outbound content policy and marketing consent (residency plan P5)', () => {
      const BODY = (text: string) => ({ components: [{ type: 'BODY', text }] });

      it('refuses a variable carrying a national ID, and never reaches the provider or the quota', async () => {
        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          components: BODY('Hello {{1}}, your visit is on {{2}}'),
        });
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-1', {
            toWaId: '966500000000',
            variables: { 1: 'Sara', 2: '1012345678' },
          } as any),
        ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
        expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
      });

      it('refuses a clinical term in a variable, and the refusal names the variable but not its value', async () => {
        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          components: BODY('Hello {{1}}, {{2}}'),
        });
        let message = '';
        try {
          await service.sendTemplateMessage(TENANT, 'tpl-1', {
            toWaId: '966500000000',
            variables: { 1: 'Sara', 2: 'your lab results are ready' },
          } as any);
        } catch (err) {
          message = (err as Error).message;
        }
        expect(message).toContain('clinical_term in "2"');
        expect(message).not.toContain('lab results');
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
      });

      it('refuses an identifier that only appears once the body is rendered', async () => {
        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          components: BODY('Your reference is {{1}}'),
        });
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-1', {
            toWaId: '966500000000',
            variables: { 1: '4111 1111 1111 1111' },
          } as any),
        ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      });

      it('finalises a CLAIMED log row as FAILED instead of stranding it in SENDING', async () => {
        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          components: BODY('Hi {{1}}'),
        });
        const qb = logs.createQueryBuilder();
        (logs.createQueryBuilder as jest.Mock).mockReturnValue(qb);
        (qb.execute as jest.Mock).mockResolvedValueOnce({ affected: 1 });
        (logs.findOneBy as jest.Mock).mockResolvedValueOnce({ id: 'log-9' });

        await expect(
          service.sendTemplateMessage(
            TENANT,
            'tpl-1',
            { toWaId: '966500000000', variables: { 1: '1012345678' } } as any,
            { logId: 'log-9' },
          ),
        ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });

        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
        expect(logs.update).toHaveBeenCalledWith(
          { id: 'log-9' },
          expect.objectContaining({ status: WHATSAPP_DELIVERY_STATUS.FAILED }),
        );
        const patch = (logs.update as jest.Mock).mock.calls[0][1];
        expect(patch.error_message).toContain('content policy');
        expect(patch.error_message).not.toContain('1012345678');
      });

      it('lets an ordinary appointment notice through', async () => {
        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          components: BODY('Hi {{1}}, your appointment is on {{2}} at {{3}}'),
        });
        const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
          toWaId: '966500000000',
          variables: { 1: 'Sara', 2: '2026-10-07', 3: '09:30' },
        } as any);
        expect(res.status).toBe(WHATSAPP_DELIVERY_STATUS.SENT);
      });

      it('refuses a MARKETING template to a customer without marketing consent', async () => {
        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          category: 'MARKETING',
        });
        customers.findOne.mockResolvedValue({
          id: 'c1',
          phone: '966500000000',
          marketing_opt_in: false,
          opted_out_at: null,
        });
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-1', {
            customerId: 'c1',
          } as any),
        ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
      });

      it('refuses a MARKETING template to a raw number (no consent record exists)', async () => {
        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          category: 'marketing',
        });
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-1', {
            toWaId: '966500000000',
          } as any),
        ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      });

      it('tags each consent refusal with a machine-readable reason, so a caller never reroutes it', async () => {
        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          category: 'MARKETING',
        });
        customers.findOne.mockResolvedValueOnce({
          id: 'c1',
          phone: '966500000000',
          marketing_opt_in: false,
          opted_out_at: null,
        });
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-1', {
            customerId: 'c1',
          } as any),
        ).rejects.toMatchObject({
          publicContext: { reason: 'NO_MARKETING_CONSENT' },
        });

        customers.findOne.mockResolvedValueOnce({
          id: 'c1',
          phone: '966500000000',
          marketing_opt_in: true,
          opted_out_at: new Date('2026-01-01T00:00:00Z'),
        });
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-1', {
            customerId: 'c1',
          } as any),
        ).rejects.toMatchObject({ publicContext: { reason: 'OPTED_OUT' } });
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
      });

      it('a send BY CONTACT is held to the linked patient’s opt-out', async () => {
        contacts.findOne.mockResolvedValueOnce({
          id: 'ct1',
          wa_id: '966500000000',
          customer: {
            id: 'c1',
            opted_out_at: new Date('2026-01-01T00:00:00Z'),
            marketing_opt_in: true,
          },
        });
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-1', {
            contactId: 'ct1',
          } as any),
        ).rejects.toMatchObject({ publicContext: { reason: 'OPTED_OUT' } });
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
      });

      it('a MARKETING send by contact needs the linked patient’s consent, and a contact with no patient has none', async () => {
        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          category: 'MARKETING',
        });

        contacts.findOne.mockResolvedValueOnce({
          id: 'ct1',
          wa_id: '966500000000',
          customer: { id: 'c1', opted_out_at: null, marketing_opt_in: false },
        });
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-1', {
            contactId: 'ct1',
          } as any),
        ).rejects.toMatchObject({
          publicContext: { reason: 'NO_MARKETING_CONSENT' },
        });

        contacts.findOne.mockResolvedValueOnce({
          id: 'ct2',
          wa_id: '966500000001',
          customer: null,
        });
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-1', {
            contactId: 'ct2',
          } as any),
        ).rejects.toMatchObject({
          publicContext: { reason: 'NO_MARKETING_CONSENT' },
        });
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
      });

      it('a consenting linked patient may be messaged by contact', async () => {
        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          category: 'MARKETING',
        });
        contacts.findOne.mockResolvedValueOnce({
          id: 'ct1',
          wa_id: '966500000000',
          customer: { id: 'c1', opted_out_at: null, marketing_opt_in: true },
        });
        const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
          contactId: 'ct1',
        } as any);
        expect(res.status).toBe(WHATSAPP_DELIVERY_STATUS.SENT);
      });

      it('passes Meta’s numeric error code back so the caller can tell a permanent failure from a passing one', async () => {
        messaging.sendAdmittedTemplate.mockResolvedValueOnce({
          success: false,
          error: 'not on WhatsApp',
          errorCode: 131026,
        });
        const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
          toWaId: '966500000000',
        } as any);
        expect(res.status).toBe(WHATSAPP_DELIVERY_STATUS.FAILED);
        expect(res.errorCode).toBe(131026);
      });

      it('sends a MARKETING template to a consenting customer, and UTILITY to anyone', async () => {
        customers.findOne.mockResolvedValue({
          id: 'c1',
          phone: '966500000000',
          marketing_opt_in: true,
          opted_out_at: null,
        });
        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          category: 'MARKETING',
        });
        const marketing = await service.sendTemplateMessage(TENANT, 'tpl-1', {
          customerId: 'c1',
        } as any);
        expect(marketing.status).toBe(WHATSAPP_DELIVERY_STATUS.SENT);

        templates.getSendableTemplate.mockResolvedValue({
          ...TEMPLATE,
          category: 'UTILITY',
        });
        const utility = await service.sendTemplateMessage(TENANT, 'tpl-1', {
          toWaId: '966500000000',
        } as any);
        expect(utility.status).toBe(WHATSAPP_DELIVERY_STATUS.SENT);
      });
    });

    it('resolves account/template/recipient, reserves quota atomically, sends, and records a SENT log', async () => {
      const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
        toWaId: '966500000000',
      } as any);

      // FND-034: reserved atomically BEFORE the provider call (no separate
      // later increment() — see UsageService.incrementIfWithinLimit).
      expect(usage.incrementIfWithinLimit).toHaveBeenCalledWith(
        TENANT,
        expect.any(String),
        1,
      );
      expect(messaging.sendAdmittedTemplate).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: TENANT,
          accountId: ACCOUNT.id,
          to: '966500000000',
          templateId: TEMPLATE.id,
        }),
      );
      expect(usage.release).not.toHaveBeenCalled();
      expect(res).toMatchObject({
        status: WHATSAPP_DELIVERY_STATUS.SENT,
        providerMessageId: 'wamid.1',
      });
    });

    // FND-034: quota is reserved BEFORE the send now, so a provider failure
    // must RELEASE it — net cost is still zero for a failed send, unchanged.
    it('releases the reservation when the provider reports failure', async () => {
      messaging.sendAdmittedTemplate.mockResolvedValueOnce({
        success: false,
        error: 'template paused',
      });

      const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
        toWaId: '966500000000',
      } as any);

      expect(usage.incrementIfWithinLimit).toHaveBeenCalled();
      expect(usage.release).toHaveBeenCalledWith(TENANT, expect.any(String), 1);
      expect(res).toMatchObject({
        status: WHATSAPP_DELIVERY_STATUS.FAILED,
        error: 'template paused',
      });
    });

    it('messaging audit 2026-11-06: a provider error is scrubbed before it is written to the log row', async () => {
      messaging.sendAdmittedTemplate.mockResolvedValueOnce({
        success: false,
        error: '(#131026) Message undeliverable to +966500000777',
      });
      await service.sendTemplateMessage(TENANT, 'tpl-1', {
        toWaId: '966500000777',
      } as any);
      const written = logs.create.mock.calls.at(-1)?.[0] as {
        error_message?: string;
      };
      expect(written.error_message).toContain('131026');
      expect(written.error_message).not.toContain('966500000777');
    });

    it('catches a provider throw, releases the reservation, and records it as a failed send rather than propagating', async () => {
      messaging.sendAdmittedTemplate.mockRejectedValueOnce(
        new Error('ECONNRESET'),
      );

      const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
        toWaId: '966500000000',
      } as any);

      expect(res).toMatchObject({
        status: WHATSAPP_DELIVERY_STATUS.FAILED,
        error: 'ECONNRESET',
      });
      expect(usage.release).toHaveBeenCalledWith(TENANT, expect.any(String), 1);
    });

    it('resolves a contact recipient and rejects one with no wa_id', async () => {
      contacts.findOne.mockResolvedValueOnce({ id: 'c1', wa_id: null });

      await expect(
        service.sendTemplateMessage(TENANT, 'tpl-1', {
          contactId: 'c1',
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    });

    // FND-031/T082 — repeated at this shared seam so a queued/worker call is
    // covered too, not just the HTTP path (SubscriptionAccessGuard).
    it('refuses to send once grace-expired (before ever calling the provider)', async () => {
      subscriptions.assertBillableActionAllowed.mockRejectedValueOnce(
        Object.assign(new Error('grace expired'), {
          code: ErrorCode.SUBSCRIPTION_GRACE_EXPIRED,
        }),
      );
      await expect(
        service.sendTemplateMessage(TENANT, 'tpl-1', {
          toWaId: '966500000000',
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.SUBSCRIPTION_GRACE_EXPIRED });
      expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
    });

    it('requires exactly one recipient selector', async () => {
      await expect(
        service.sendTemplateMessage(TENANT, 'tpl-1', {} as any),
      ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
    });

    it('propagates quota exhaustion before ever calling the provider', async () => {
      usage.incrementIfWithinLimit.mockResolvedValueOnce({
        applied: false,
        used: 100,
        limit: 100,
      });

      await expect(
        service.sendTemplateMessage(TENANT, 'tpl-1', {
          toWaId: '966500000000',
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.USAGE_LIMIT_EXCEEDED });
      expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
    });

    // ── FND-024 — RED: this is the "ad-hoc path checks consent not at all"
    // half of the finding. resolveRecipient() only ever reads
    // `customer.phone`; nothing here reads an opt-out signal, so a customer
    // who has told the business "STOP" over WhatsApp still receives manual/
    // scheduled sends through this seam. The campaign path is a SEPARATE gap
    // — see campaign-dispatch.service.spec.ts's consent block, corrected to
    // that file since campaign.service.ts (named in tasks.md) is pure CRUD
    // with no dispatch/consent logic.
    describe('opt-out suppression (FND-024 — ad-hoc/direct send path)', () => {
      it('[FND-024] refuses to send to a customer who has opted out via an inbound message, before ever calling the provider', async () => {
        customers.findOne.mockResolvedValueOnce({
          id: 'cust-1',
          phone: '966500000000',
          opted_out_at: new Date('2026-01-01T00:00:00Z'),
        });

        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-1', {
            customerId: 'cust-1',
          } as any),
        ).rejects.toThrow();
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
      });

      it('still sends to a customer who has never opted out (regression guard)', async () => {
        customers.findOne.mockResolvedValueOnce({
          id: 'cust-1',
          phone: '966500000000',
          opted_out_at: null,
        });

        const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
          customerId: 'cust-1',
        } as any);

        expect(messaging.sendAdmittedTemplate).toHaveBeenCalled();
        expect(res).toMatchObject({ status: WHATSAPP_DELIVERY_STATUS.SENT });
      });

      it('a raw toWaId send with no linked customer is unaffected — nothing to check consent against (regression guard)', async () => {
        const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
          toWaId: '966500000000',
        } as any);

        expect(messaging.sendAdmittedTemplate).toHaveBeenCalled();
        expect(res).toMatchObject({ status: WHATSAPP_DELIVERY_STATUS.SENT });
      });
    });

    // ── FND-021 — RED: the DTO already declares an optional `variables` field
    // (contrary to contracts/api-contracts.md's framing of it as a NEW field —
    // recorded here since the actual gap is narrower: no pre-flight check that
    // a template's declared placeholders are actually satisfied before the
    // provider call, and the manual Send dialog has no UI to enter them at
    // all). `template.components` uses the REAL stored shape
    // (`{ components: [{ type: 'BODY', text: '...' }] }` — confirmed in
    // whatsapp-template-sync.service.spec.ts's "wraps Meta's array into the
    // jsonb object column").
    describe('template-variable completeness (FND-021 — manual templated send)', () => {
      const TEMPLATE_WITH_VARS = {
        waba_id: 'waba-1',
        id: 'tpl-2',
        name: 'appointment_reminder',
        language: 'en',
        components: {
          components: [
            { type: 'BODY', text: 'Hi {{1}}, your appointment is on {{2}}.' },
          ],
        },
      };

      it('[FND-021] refuses a send missing a declared placeholder, before ever calling the provider', async () => {
        templates.getSendableTemplate.mockResolvedValueOnce(TEMPLATE_WITH_VARS);

        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-2', {
            toWaId: '966500000000',
            variables: { '1': 'Sara' }, // missing "2"
          } as any),
        ).rejects.toThrow();
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
      });

      it('[FND-021] refuses a send with no variables at all when the template declares placeholders', async () => {
        templates.getSendableTemplate.mockResolvedValueOnce(TEMPLATE_WITH_VARS);

        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-2', {
            toWaId: '966500000000',
          } as any),
        ).rejects.toThrow();
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
      });

      it('sends when every declared placeholder is supplied (regression guard)', async () => {
        templates.getSendableTemplate.mockResolvedValueOnce(TEMPLATE_WITH_VARS);

        const res = await service.sendTemplateMessage(TENANT, 'tpl-2', {
          toWaId: '966500000000',
          variables: { '1': 'Sara', '2': '2026-06-15 10:00' },
        } as any);

        expect(messaging.sendAdmittedTemplate).toHaveBeenCalledWith(
          expect.objectContaining({
            variables: { '1': 'Sara', '2': '2026-06-15 10:00' },
          }),
        );
        expect(res).toMatchObject({ status: WHATSAPP_DELIVERY_STATUS.SENT });
      });

      it('sends parameters in the TEMPLATE order, not the caller map order, and drops extras', async () => {
        templates.getSendableTemplate.mockResolvedValueOnce(TEMPLATE_WITH_VARS);

        await service.sendTemplateMessage(TENANT, 'tpl-2', {
          toWaId: '966500000000',
          // Built in the "wrong" order with an unrelated key.
          variables: {
            '2': '2026-06-15 10:00',
            cancelUrl: 'https://x',
            '1': 'Sara',
          },
        } as any);

        expect(messaging.sendAdmittedTemplate).toHaveBeenCalledWith(
          expect.objectContaining({
            templateParameters: ['1', '2'],
            parameterFormat: 'POSITIONAL',
          }),
        );
      });

      it("routes the sender ONTO the template's WABA (template first, sender second — audit R4)", async () => {
        templates.getSendableTemplate.mockResolvedValueOnce(TEMPLATE_WITH_VARS);
        await service.sendTemplateMessage(TENANT, 'tpl-2', {
          toWaId: '966500000000',
          branchId: 'br-1',
          variables: { '1': 'Sara', '2': 'x' },
        } as any);
        expect(templates.getSendableTemplate).toHaveBeenCalledWith(
          TENANT,
          'tpl-2',
        );
        expect(router.resolveForSend).toHaveBeenCalledWith(TENANT, {
          accountId: undefined,
          branchId: 'br-1',
          wabaId: 'waba-1',
        });
      });

      it('G5: refuses before Meta when the resolved sender is on another WABA (explicit accountId)', async () => {
        templates.getSendableTemplate.mockResolvedValueOnce(TEMPLATE_WITH_VARS);
        router.resolveForSend.mockResolvedValueOnce({
          ...ACCOUNT,
          wabaId: 'waba-2',
        });
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-2', {
            accountId: 'acc-2',
            toWaId: '966500000000',
            variables: { '1': 'Sara', '2': 'x' },
          } as any),
        ).rejects.toMatchObject({ publicContext: { reason: 'WABA_MISMATCH' } });
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
      });

      it('G5: refuses a template whose WABA is unknown instead of skipping the check', async () => {
        templates.getSendableTemplate.mockResolvedValueOnce({
          ...TEMPLATE_WITH_VARS,
          waba_id: undefined,
        });
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-2', {
            toWaId: '966500000000',
            variables: { '1': 'Sara', '2': 'x' },
          } as any),
        ).rejects.toMatchObject({
          publicContext: { reason: 'TEMPLATE_WABA_UNKNOWN' },
        });
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
      });

      describe('dynamic link button', () => {
        const WITH_BUTTON = {
          waba_id: 'waba-1',
          id: 'tpl-3',
          name: 'appointment_confirmation_ar',
          language: 'ar',
          components: {
            components: [
              { type: 'BODY', text: 'Hi {{1}}, confirmed for {{2}}.' },
              {
                type: 'BUTTONS',
                buttons: [
                  { type: 'QUICK_REPLY', text: 'Stop' },
                  {
                    type: 'URL',
                    text: 'Change',
                    url: 'https://app.test/appointment-action/{{1}}',
                  },
                ],
              },
            ],
          },
        };

        it('refuses a send that has no value for the link button — Meta is never called', async () => {
          templates.getSendableTemplate.mockResolvedValueOnce(WITH_BUTTON);
          await expect(
            service.sendTemplateMessage(TENANT, 'tpl-3', {
              toWaId: '966500000000',
              variables: { '1': 'Sara', '2': 'Sunday' },
            } as any),
          ).rejects.toThrow(/button_1/);
          expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
        });

        it('passes the link value to the provider addressed by the button real index', async () => {
          templates.getSendableTemplate.mockResolvedValueOnce(WITH_BUTTON);
          await service.sendTemplateMessage(TENANT, 'tpl-3', {
            toWaId: '966500000000',
            variables: { '1': 'Sara', '2': 'Sunday', button_1: 'tok-ABC' },
          } as any);
          expect(messaging.sendAdmittedTemplate).toHaveBeenCalledWith(
            expect.objectContaining({
              templateParameters: ['1', '2'],
              buttonParameters: [{ index: 1, text: 'tok-ABC' }],
            }),
          );
        });

        it('does not run the identifier detector on the secret token', async () => {
          templates.getSendableTemplate.mockResolvedValueOnce(WITH_BUTTON);
          const res = await service.sendTemplateMessage(TENANT, 'tpl-3', {
            toWaId: '966500000000',
            variables: {
              '1': 'Sara',
              '2': 'Sunday',
              button_1: 'aB1234567890cD',
            },
          } as any);
          expect(res).toMatchObject({ status: WHATSAPP_DELIVERY_STATUS.SENT });
        });
      });

      it('does not send when the template is not sendable (pending / rejected / paused)', async () => {
        templates.getSendableTemplate.mockRejectedValueOnce(
          Object.assign(new Error('Only approved templates can be sent'), {
            code: ErrorCode.UNPROCESSABLE_ENTITY,
          }),
        );
        await expect(
          service.sendTemplateMessage(TENANT, 'tpl-2', {
            toWaId: '966500000000',
          } as any),
        ).rejects.toThrow(/approved/);
        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
      });

      it.each([132015, 132016, 132001])(
        'refreshes the template from Meta when Meta refuses with template-state error %s',
        async (errorCode) => {
          messaging.sendAdmittedTemplate.mockResolvedValueOnce({
            success: false,
            error: '400: paused',
            errorCode,
          });

          const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
            toWaId: '966500000000',
          } as any);

          expect(res.status).toBe(WHATSAPP_DELIVERY_STATUS.FAILED);
          expect(templates.refresh).toHaveBeenCalledWith(TENANT, 'tpl-1');
        },
      );

      it('does NOT refresh on an unrelated provider failure (e.g. recipient not on WhatsApp)', async () => {
        messaging.sendAdmittedTemplate.mockResolvedValueOnce({
          success: false,
          error: '400: nope',
          errorCode: 131026,
        });
        await service.sendTemplateMessage(TENANT, 'tpl-1', {
          toWaId: '966500000000',
        } as any);
        expect(templates.refresh).not.toHaveBeenCalled();
      });

      it('a template with no recorded components imposes no variable requirement (regression guard — pre-existing/not-yet-synced templates)', async () => {
        // TEMPLATE (the default fixture) has no `components` at all.
        const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
          toWaId: '966500000000',
        } as any);

        expect(messaging.sendAdmittedTemplate).toHaveBeenCalled();
        expect(res).toMatchObject({ status: WHATSAPP_DELIVERY_STATUS.SENT });
      });
    });

    describe('claim (gap-closure pass — atomic QUEUED -> SENDING, §0.8.11)', () => {
      it('claims the log row (QUEUED -> SENDING) before sending, then updates that SAME row in place', async () => {
        const qb = logs.createQueryBuilder();
        (logs.createQueryBuilder as jest.Mock).mockReturnValue(qb);
        (qb.execute as jest.Mock).mockResolvedValueOnce({ affected: 1 });
        (logs.findOneBy as jest.Mock).mockResolvedValueOnce({
          id: 'log-1',
          status: WHATSAPP_DELIVERY_STATUS.SENT,
        });

        const res = await service.sendTemplateMessage(
          TENANT,
          'tpl-1',
          { toWaId: '966500000000' } as any,
          { logId: 'log-1' },
        );

        expect(qb.update).toHaveBeenCalled();
        expect(qb.set).toHaveBeenCalledWith(
          expect.objectContaining({ status: WHATSAPP_DELIVERY_STATUS.SENDING }),
        );
        expect(messaging.sendAdmittedTemplate).toHaveBeenCalled();
        expect(logs.update).toHaveBeenCalledWith(
          { id: 'log-1' },
          expect.objectContaining({ status: WHATSAPP_DELIVERY_STATUS.SENT }),
        );
        expect(logs.create).not.toHaveBeenCalled(); // no SECOND row created
        expect(res).toMatchObject({ status: WHATSAPP_DELIVERY_STATUS.SENT });
      });

      describe('[IDM-08] sendTemplateMessageOnce (Idempotency-Key)', () => {
        const once = () =>
          service.sendTemplateMessageOnce(
            TENANT,
            'tpl-1',
            { toWaId: '966500000000' } as any,
            'key-1',
          );

        it('first request: inserts a QUEUED row keyed by tenant+key, claims it and sends exactly once', async () => {
          logs.create.mockImplementation((v: object) => ({ ...v }));
          logs.save.mockResolvedValueOnce({ id: 'log-1' });
          const q = logs.createQueryBuilder();
          (logs.createQueryBuilder as jest.Mock).mockReturnValue(q);
          (q.execute as jest.Mock).mockResolvedValue({ affected: 1 });
          (logs.findOneBy as jest.Mock).mockResolvedValue({
            id: 'log-1',
            status: 'SENT',
          });

          await once();

          expect(logs.create).toHaveBeenCalledWith(
            expect.objectContaining({
              status: WHATSAPP_DELIVERY_STATUS.QUEUED,
              source_ref: `manual-send:${TENANT}:key-1`,
            }),
          );
          expect(messaging.sendAdmittedTemplate).toHaveBeenCalledTimes(1);
        });

        it('a repeat with the same key (unique violation, row already claimed) NEVER sends and returns the current state', async () => {
          logs.create.mockImplementation((v: object) => ({ ...v }));
          logs.save.mockRejectedValueOnce(
            Object.assign(new Error('dup'), { code: '23505' }),
          );
          (logs.findOneBy as jest.Mock).mockResolvedValue({
            id: 'log-1',
            status: WHATSAPP_DELIVERY_STATUS.SENT,
            provider_ref: 'wamid.first',
          });
          const q = logs.createQueryBuilder();
          (logs.createQueryBuilder as jest.Mock).mockReturnValue(q);
          (q.execute as jest.Mock).mockResolvedValue({ affected: 0 });

          const res = await once();

          expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
          expect(res).toMatchObject({
            status: WHATSAPP_DELIVERY_STATUS.SENT,
            providerMessageId: 'wamid.first',
            duplicate: true,
          });
        });

        it('a send refused before any Meta request settles the claimed row FAILED and rethrows', async () => {
          logs.create.mockImplementation((v: object) => ({ ...v }));
          logs.save.mockResolvedValueOnce({ id: 'log-1' });
          const q = logs.createQueryBuilder();
          (logs.createQueryBuilder as jest.Mock).mockReturnValue(q);
          (q.execute as jest.Mock).mockResolvedValue({ affected: 1 });
          // claim ok, then the template lookup refuses the send
          templates.getSendableTemplate.mockRejectedValueOnce(
            new Error('template not approved'),
          );

          await expect(once()).rejects.toThrow('template not approved');
          expect(q.set).toHaveBeenCalledWith(
            expect.objectContaining({
              status: WHATSAPP_DELIVERY_STATUS.FAILED,
            }),
          );
          expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
        });
      });

      describe('[IDM-06/07/10] ambiguous-safe queued send', () => {
        const run = () =>
          service.sendTemplateMessage(
            TENANT,
            'tpl-1',
            { toWaId: '966500000000' } as any,
            { logId: 'log-1' },
          );
        const claimOk = () => {
          const q = logs.createQueryBuilder();
          (logs.createQueryBuilder as jest.Mock).mockReturnValue(q);
          (q.execute as jest.Mock).mockResolvedValue({ affected: 1 });
          (logs.findOneBy as jest.Mock).mockResolvedValue({ id: 'log-1' });
          return q;
        };

        it('marks send_attempted BEFORE calling Meta', async () => {
          claimOk();
          const order: string[] = [];
          (logs.update as jest.Mock).mockImplementation(
            async (_w, set: any) => {
              if (set.send_attempted === true) order.push('marker');
              return { affected: 1 };
            },
          );
          messaging.sendAdmittedTemplate.mockImplementationOnce(async () => {
            order.push('send');
            return { success: true, providerMessageId: 'wamid.1' };
          });
          await run();
          expect(order).toEqual(['marker', 'send']);
        });

        it('an ambiguous outcome parks the row SEND_UNCERTAIN (never QUEUED/FAILED) and still reports FAILED+ambiguous', async () => {
          claimOk();
          messaging.sendAdmittedTemplate.mockResolvedValueOnce({
            success: false,
            error: 'Meta API timeout',
            ambiguous: true,
          });
          const res = await run();
          expect(logs.update).toHaveBeenCalledWith(
            { id: 'log-1' },
            expect.objectContaining({
              status: WHATSAPP_DELIVERY_STATUS.UNCERTAIN,
            }),
          );
          expect(res).toMatchObject({ status: 'FAILED', ambiguous: true });
        });

        it('a DEFINITE transient refusal (throttle) goes back to QUEUED with the marker cleared, so the retry can resend', async () => {
          claimOk();
          messaging.sendAdmittedTemplate.mockResolvedValueOnce({
            success: false,
            error: '400: throttled',
            errorCode: 130429,
          });
          await run();
          expect(logs.update).toHaveBeenCalledWith(
            { id: 'log-1' },
            expect.objectContaining({
              status: WHATSAPP_DELIVERY_STATUS.QUEUED,
              send_attempted: false,
            }),
          );
        });

        it('a permanent refusal is FAILED, not re-queued', async () => {
          claimOk();
          messaging.sendAdmittedTemplate.mockResolvedValueOnce({
            success: false,
            error: '400: template paused',
            errorCode: 132015,
          });
          await run();
          expect(logs.update).toHaveBeenCalledWith(
            { id: 'log-1' },
            expect.objectContaining({
              status: WHATSAPP_DELIVERY_STATUS.FAILED,
            }),
          );
        });

        it('[IDM-10] Meta accepted but the log write fails: reports SENT with the wamid (no throw => no retry / email fallback)', async () => {
          claimOk();
          messaging.sendAdmittedTemplate.mockResolvedValueOnce({
            success: true,
            providerMessageId: 'wamid.ok',
          });
          (logs.update as jest.Mock).mockImplementation(
            async (_w, set: any) => {
              if (set.status === WHATSAPP_DELIVERY_STATUS.SENT)
                throw new Error('db down');
              return { affected: 1 };
            },
          );
          const res = await run();
          expect(res).toMatchObject({
            status: WHATSAPP_DELIVERY_STATUS.SENT,
            providerMessageId: 'wamid.ok',
            persistFailed: true,
          });
        });

        it('a stale SENDING row whose provider call was started is parked SEND_UNCERTAIN, not re-sent', async () => {
          const q = logs.createQueryBuilder();
          (logs.createQueryBuilder as jest.Mock).mockReturnValue(q);
          (q.execute as jest.Mock).mockResolvedValue({ affected: 0 });
          const res = await run();
          expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
          expect(q.set).toHaveBeenCalledWith({
            status: WHATSAPP_DELIVERY_STATUS.UNCERTAIN,
          });
          expect(res).toMatchObject({ duplicate: true });
        });
      });

      it('skips the send entirely when the claim affects zero rows (already claimed/handled — redelivered job)', async () => {
        const qb = logs.createQueryBuilder();
        (logs.createQueryBuilder as jest.Mock).mockReturnValue(qb);
        (qb.execute as jest.Mock).mockResolvedValueOnce({ affected: 0 });

        const res = await service.sendTemplateMessage(
          TENANT,
          'tpl-1',
          { toWaId: '966500000000' } as any,
          { logId: 'log-1' },
        );

        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
        expect(res).toMatchObject({ duplicate: true, logId: 'log-1' });
      });

      it('does not attempt a claim when no claim is supplied (immediate/campaign send paths unaffected)', async () => {
        await service.sendTemplateMessage(TENANT, 'tpl-1', {
          toWaId: '966500000000',
        } as any);
        expect(logs.createQueryBuilder).not.toHaveBeenCalled();
        expect(messaging.sendAdmittedTemplate).toHaveBeenCalled();
      });
    });

    describe('claim recovery — stale SENDING is reclaimable (gap-closure pass, §0.8.5)', () => {
      it('the claim WHERE clause allows a SENDING row whose claimed_at is stale/NULL, not just QUEUED — otherwise a crashed mid-send worker blocks retry forever', async () => {
        const qb = logs.createQueryBuilder();
        (logs.createQueryBuilder as jest.Mock).mockReturnValue(qb);
        (qb.execute as jest.Mock).mockResolvedValueOnce({ affected: 1 });
        (logs.findOneBy as jest.Mock).mockResolvedValueOnce({
          id: 'log-1',
          status: WHATSAPP_DELIVERY_STATUS.SENT,
        });

        await service.sendTemplateMessage(
          TENANT,
          'tpl-1',
          { toWaId: '966500000000' } as any,
          { logId: 'log-1' },
        );

        expect(qb.where).toHaveBeenCalledWith(
          expect.stringContaining(
            'status = :sending AND send_attempted = false AND (claimed_at IS NULL OR claimed_at < :staleCutoff)',
          ),
          expect.objectContaining({ logId: 'log-1', tenantId: TENANT }),
        );
        // The claim itself stamps a fresh claimed_at, so a genuinely-fresh
        // in-flight SENDING (not yet stale) is never matched by this same claim.
        expect(qb.set).toHaveBeenCalledWith(
          expect.objectContaining({ claimed_at: expect.any(Function) }),
        );
      });

      it('a redelivered job successfully reclaims a stale SENDING row and sends for real (does not report it as a duplicate)', async () => {
        const qb = logs.createQueryBuilder();
        (logs.createQueryBuilder as jest.Mock).mockReturnValue(qb);
        // affected: 1 simulates the WHERE clause's SENDING+stale branch matching.
        (qb.execute as jest.Mock).mockResolvedValueOnce({ affected: 1 });
        (logs.findOneBy as jest.Mock).mockResolvedValueOnce({
          id: 'log-1',
          status: WHATSAPP_DELIVERY_STATUS.SENT,
        });

        const res = await service.sendTemplateMessage(
          TENANT,
          'tpl-1',
          { toWaId: '966500000000' } as any,
          { logId: 'log-1' },
        );

        expect(messaging.sendAdmittedTemplate).toHaveBeenCalled();
        expect(res).toMatchObject({ status: WHATSAPP_DELIVERY_STATUS.SENT });
        expect((res as { duplicate?: boolean }).duplicate).toBeUndefined();
      });
    });

    describe('reconciliation — stale reclaim with a prior provider_ref already on file (gap-closure pass, §0.11)', () => {
      it('does NOT call the provider again when the reclaimed row already has a provider_ref — reconciles to SENT instead', async () => {
        const qb = logs.createQueryBuilder();
        (logs.createQueryBuilder as jest.Mock).mockReturnValue(qb);
        (qb.execute as jest.Mock).mockResolvedValueOnce({ affected: 1 });
        // Pre-claim read (inside claimQueuedLog) finds a prior attempt already
        // recorded a wamid before crashing — the row we are about to reclaim.
        (logs.findOne as jest.Mock).mockResolvedValueOnce({
          id: 'log-1',
          provider_ref: 'wamid.PRIOR',
        });
        (logs.findOneBy as jest.Mock).mockResolvedValueOnce({
          id: 'log-1',
          status: WHATSAPP_DELIVERY_STATUS.SENT,
        });

        const res = await service.sendTemplateMessage(
          TENANT,
          'tpl-1',
          { toWaId: '966500000000' } as any,
          { logId: 'log-1' },
        );

        expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
        expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
        expect(res).toMatchObject({
          status: WHATSAPP_DELIVERY_STATUS.SENT,
          providerMessageId: 'wamid.PRIOR',
          reconciled: true,
        });
        expect(logs.update).toHaveBeenCalledWith(
          { id: 'log-1' },
          expect.objectContaining({
            status: WHATSAPP_DELIVERY_STATUS.SENT,
            provider_ref: 'wamid.PRIOR',
          }),
        );
      });

      it('persists provider_ref on a normal (non-reconciled) successful send, so a FUTURE stale reclaim could detect it', async () => {
        const qb = logs.createQueryBuilder();
        (logs.createQueryBuilder as jest.Mock).mockReturnValue(qb);
        (qb.execute as jest.Mock).mockResolvedValueOnce({ affected: 1 });
        (logs.findOne as jest.Mock).mockResolvedValueOnce(null); // fresh QUEUED claim, no prior attempt
        (logs.findOneBy as jest.Mock).mockResolvedValueOnce({
          id: 'log-1',
          status: WHATSAPP_DELIVERY_STATUS.SENT,
        });

        await service.sendTemplateMessage(
          TENANT,
          'tpl-1',
          { toWaId: '966500000000' } as any,
          { logId: 'log-1' },
        );

        expect(messaging.sendAdmittedTemplate).toHaveBeenCalled();
        expect(logs.update).toHaveBeenCalledWith(
          { id: 'log-1' },
          expect.objectContaining({ provider_ref: 'wamid.1' }),
        );
      });
    });
  });

  describe('claimBySourceRef / finalizeBySourceRef (gap-closure pass, §0.11 — workflow session-send idempotency)', () => {
    it('claims by inserting a SENDING row keyed on sourceRef', async () => {
      const res = await service.claimBySourceRef(
        TENANT,
        'WHATSAPP',
        'workflow-action:run-1:0',
      );

      expect(logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'WHATSAPP',
          status: WHATSAPP_DELIVERY_STATUS.SENDING,
          source_ref: 'workflow-action:run-1:0',
        }),
      );
      expect(res.claimed).toBe(true);
    });

    it('reports NOT claimed and returns the existing row when the unique index rejects a second insert for the same sourceRef', async () => {
      const existing = {
        id: 'log-existing',
        source_ref: 'workflow-action:run-1:0',
        status: WHATSAPP_DELIVERY_STATUS.SENT,
      };
      logs.save.mockRejectedValueOnce(
        Object.assign(new Error('duplicate key'), { code: '23505' }),
      );
      (logs.findOneBy as jest.Mock).mockResolvedValueOnce(existing);

      const res = await service.claimBySourceRef(
        TENANT,
        'WHATSAPP',
        'workflow-action:run-1:0',
      );

      expect(res).toEqual({ claimed: false, log: existing });
    });

    it('propagates a non-unique-violation error rather than swallowing it', async () => {
      logs.save.mockRejectedValueOnce(new Error('connection reset'));

      await expect(
        service.claimBySourceRef(TENANT, 'WHATSAPP', 'workflow-action:run-1:0'),
      ).rejects.toThrow('connection reset');
    });

    it('finalizeBySourceRef updates the SAME claimed row in place', async () => {
      await service.finalizeBySourceRef(
        'log-1',
        WHATSAPP_DELIVERY_STATUS.SENT,
        { providerRef: 'wamid.9', sentAt: new Date() },
      );

      expect(logs.update).toHaveBeenCalledWith(
        { id: 'log-1' },
        expect.objectContaining({
          status: WHATSAPP_DELIVERY_STATUS.SENT,
          provider_ref: 'wamid.9',
        }),
      );
    });
  });

  describe('scheduleMessage', () => {
    it('validates routing/template/recipient up front and enqueues a delayed send job', async () => {
      const scheduledAt = new Date(Date.now() + 60_000).toISOString();

      const res = await service.scheduleMessage(TENANT, 'tpl-1', {
        toWaId: '966500000000',
        scheduledAt,
      } as any);

      expect(templates.getSendableTemplate).toHaveBeenCalledWith(
        TENANT,
        'tpl-1',
      );
      expect(router.resolveForSend).toHaveBeenCalledWith(
        TENANT,
        expect.objectContaining({ wabaId: 'waba-1' }),
      );
      expect(queue.enqueueWhatsappSend).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: TENANT, templateId: 'tpl-1' }),
        expect.objectContaining({ delay: expect.any(Number) }),
      );
      expect(res).toMatchObject({ status: WHATSAPP_DELIVERY_STATUS.QUEUED });
    });

    it('requires scheduledAt', async () => {
      await expect(
        service.scheduleMessage(TENANT, 'tpl-1', {
          toWaId: '966500000000',
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
      expect(queue.enqueueWhatsappSend).not.toHaveBeenCalled();
    });
  });
});

/**
 * Admin free access, end-to-end through the REAL usage/access chain.
 *
 * The suite above mocks UsageService wholesale, so it cannot see the defect
 * this covers: `POST /whatsapp/templates/:id/send` returned
 * "No active subscription found for this tenant" for a clinic the super admin
 * had explicitly granted access to. `SubscriptionAccessGuard` admitted the
 * request (feature override), then `UsageService.incrementIfWithinLimit` →
 * `resolveSubscription()` demanded a subscription that, by design, does not
 * exist. Here the real UsageService + real AccessControlService are wired up so
 * the send path is exercised exactly as production runs it; only repositories
 * and the leaf platform services are stubbed.
 */
describe('WhatsappExecutionService — admin free access (real UsageService + AccessControlService)', () => {
  let service: WhatsappExecutionService;
  let messaging: { sendAdmittedTemplate: jest.Mock };
  let subscriptionRepo: MockRepository;
  let usageRepo: MockRepository;
  let featureDefsRepo: MockRepository;
  let featurePlansRepo: MockRepository;
  let billingMode: { isPaidMode: jest.Mock };
  let freeOverrides: { hasActive: jest.Mock; getActive: jest.Mock };
  let featureFlags: { getStates: jest.Mock };

  /** An authoritative super-admin grant for `keys`. */
  const grantOf = (...keys: FeatureKey[]) =>
    new Map(
      keys.map((k) => [
        k,
        {
          granted: true,
          suspended: false,
          source: FeatureFlagSource.PLATFORM_ADMIN,
        },
      ]),
    );

  async function build() {
    const logs = createMockRepository();
    const contacts = createMockRepository();
    const customers = createMockRepository();
    logs.create.mockImplementation((v: object) => ({ ...v }));
    logs.save.mockImplementation(async (v: object) => ({ id: 'log-1', ...v }));

    subscriptionRepo = createMockRepository();
    // T045 (015-db-api-efficiency-audit, P7-2/ORM-001): UsageService's
    // findCurrentSubscriptionWithPlan now reads the tenant FK column via
    // entity metadata (R-11) instead of `findOne({ relations })`.
    (subscriptionRepo as unknown as { metadata: unknown }).metadata = {
      name: 'Subscription',
      findRelationWithPropertyPath: (path: string) =>
        path === 'tenant'
          ? { joinColumns: [{ databaseName: 'tenantId' }] }
          : undefined,
    };
    usageRepo = createMockRepository();
    usageRepo.createQueryBuilder.mockImplementation(() =>
      createMockQueryBuilder(),
    );
    featureDefsRepo = createMockRepository();
    featurePlansRepo = createMockRepository();
    featureDefsRepo.find.mockResolvedValue([]);
    featurePlansRepo.find.mockResolvedValue([]);

    // Paid platform, and NO tenant-wide free-access override — this tenant's
    // access comes solely from the per-feature super-admin grant.
    billingMode = { isPaidMode: jest.fn().mockResolvedValue(true) };
    freeOverrides = {
      hasActive: jest.fn().mockResolvedValue(false),
      getActive: jest.fn().mockResolvedValue(null),
    };
    featureFlags = { getStates: jest.fn().mockResolvedValue(new Map()) };

    messaging = {
      sendAdmittedTemplate: jest
        .fn()
        .mockResolvedValue({ success: true, providerMessageId: 'wamid.free' }),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        WhatsappExecutionService,
        UsageService,
        AccessControlService,
        // Real policy, stubbed cache/mode: the cache always misses so every
        // assertion exercises a genuine resolution, and the mode is ENFORCE
        // (production default), so a denial really denies.
        { provide: AccessCacheService, useValue: createMockAccessCache() },
        {
          provide: AccessPolicyModeService,
          useValue: createMockAccessPolicyMode(),
        },
        // No clinic-level free trial: these cases are about admin grants.
        {
          provide: TenantTrialService,
          // Rule 0 reads the clinic's standing first: an approved, active clinic.
          useValue: {
            getActive: jest.fn().mockResolvedValue(null),
            getAccessState: jest.fn().mockResolvedValue({
              exists: true,
              approvalStatus: 'APPROVED',
              isActive: true,
              trial: null,
            }),
          },
        },
        { provide: getRepositoryToken(NotificationLog), useValue: logs },
        { provide: getRepositoryToken(WhatsappContact), useValue: contacts },
        { provide: getRepositoryToken(Customer), useValue: customers },
        {
          provide: getRepositoryToken(Subscription),
          useValue: subscriptionRepo,
        },
        { provide: getRepositoryToken(SubscriptionUsage), useValue: usageRepo },
        {
          provide: getRepositoryToken(FeatureDefinition),
          useValue: featureDefsRepo,
        },
        {
          provide: getRepositoryToken(FeaturePlan),
          useValue: featurePlansRepo,
        },
        { provide: BillingModeService, useValue: billingMode },
        { provide: FreeAccessOverrideService, useValue: freeOverrides },
        { provide: FeatureFlagService, useValue: featureFlags },
        {
          provide: TenantUsageLimitOverrideService,
          useValue: {
            getActive: jest.fn().mockResolvedValue(null),
            getActiveMap: jest.fn().mockResolvedValue(new Map()),
          },
        },
        {
          provide: TenantEntitlementLedgerService,
          useValue: { capacityMap: jest.fn().mockResolvedValue(new Map()) },
        },
        {
          provide: TenantMetricCreditsService,
          useValue: {
            tryDebit: jest.fn().mockResolvedValue(false),
            balanceMap: jest.fn().mockResolvedValue(new Map()),
          },
        },
        {
          provide: SystemSettingService,
          useValue: { getTyped: jest.fn().mockResolvedValue(5) },
        },
        {
          provide: ConfigService,
          useValue: { get: jest.fn().mockReturnValue(14) },
        },
        {
          provide: WhatsappMessageRouter,
          useValue: { resolveForSend: jest.fn().mockResolvedValue(ACCOUNT) },
        },
        {
          provide: WhatsappTemplateService,
          useValue: {
            getSendableTemplate: jest.fn().mockResolvedValue(TEMPLATE),
          },
        },
        { provide: WhatsappMessagingService, useValue: messaging },
        { provide: QueueService, useValue: { enqueueWhatsappSend: jest.fn() } },
        { provide: TenantContextService, useValue: new TenantContextService() },
        {
          provide: SubscriptionService,
          useValue: { assertBillableActionAllowed: jest.fn() },
        },
      ],
    }).compile();
    service = moduleRef.get(WhatsappExecutionService);
  }

  beforeEach(build);
  afterEach(() => jest.clearAllMocks());

  /**
   * T045 (015-db-api-efficiency-audit, P7-2): `UsageService
   * .findCurrentSubscriptionWithPlan` reads via `createQueryBuilder()
   * .getOne()`, not `findOne()` — primes BOTH mechanisms (AccessControlService,
   * built against this same repo, may have its own unaffected lookups) so
   * every pre-existing `subscriptionRepo.findOne.mockResolvedValue(...)` call
   * site keeps working regardless of which one actually gets invoked.
   */
  function mockSubscription(row: unknown) {
    subscriptionRepo.findOne.mockResolvedValue(row as never);
    const qb = createMockQueryBuilder();
    qb.getOne = jest.fn().mockResolvedValue(row);
    subscriptionRepo.createQueryBuilder.mockReturnValue(qb);
  }

  it('[1] sends successfully with NO subscription when the whatsapp feature is granted', async () => {
    mockSubscription(null); // free-access tenant: no subscription
    featureFlags.getStates.mockResolvedValue(grantOf(FeatureKey.WHATSAPP));

    const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
      toWaId: '966500000000',
    } as any);

    expect(res).toMatchObject({
      status: WHATSAPP_DELIVERY_STATUS.SENT,
      providerMessageId: 'wamid.free',
    });
    expect(messaging.sendAdmittedTemplate).toHaveBeenCalled();
  });

  it('[5] never surfaces "No active subscription found" on that path', async () => {
    mockSubscription(null);
    featureFlags.getStates.mockResolvedValue(grantOf(FeatureKey.WHATSAPP));

    await expect(
      service.sendTemplateMessage(TENANT, 'tpl-1', {
        toWaId: '966500000000',
      } as any),
    ).resolves.toBeDefined();
  });

  /**
   * The refusal is the platform's standard access denial, NOT the
   * `404 No active subscription found for this tenant` this path used to raise
   * from `resolveSubscription()`. That response described the platform's own
   * billing internals to answer what is simply "you may not use WhatsApp", and
   * on public booking and guest chat it reached unauthenticated visitors.
   */
  it('[2] is DENIED with no subscription and no grant of any kind', async () => {
    mockSubscription(null);
    featureFlags.getStates.mockResolvedValue(new Map()); // nothing granted

    await expect(
      service.sendTemplateMessage(TENANT, 'tpl-1', {
        toWaId: '966500000000',
      } as any),
    ).rejects.toMatchObject({ code: ErrorCode.NO_ACTIVE_SUBSCRIPTION });
    expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
  });

  it('[4] a grant for an unrelated feature does not unlock WhatsApp', async () => {
    mockSubscription(null);
    // Only Payments is granted. Deliberately NOT Campaigns: campaigns DECLARE
    // whatsapp as a dependency, so granting campaigns is meant to open
    // whatsapp — a campaign that cannot send is not a granted campaign.
    featureFlags.getStates.mockResolvedValue(grantOf(FeatureKey.PAYMENTS));

    await expect(
      service.sendTemplateMessage(TENANT, 'tpl-1', {
        toWaId: '966500000000',
      } as any),
    ).rejects.toMatchObject({ code: ErrorCode.NO_ACTIVE_SUBSCRIPTION });
    expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
  });

  it('[3] a paid tenant keeps plan quota enforcement even with the feature flag on', async () => {
    mockSubscription({
      id: 'sub-1',
      status: 'ACTIVE',
      ends_at: new Date(Date.now() + 86_400_000),
      plan: { max_whatsapp_messages: 100 },
    });
    featureFlags.getStates.mockResolvedValue(grantOf(FeatureKey.WHATSAPP));
    // The atomic admission UPDATE (2nd query builder — the 1st is the
    // idempotent upsert) matches no row → monthly cap already exhausted.
    const insertQb = createMockQueryBuilder();
    const updateQb = createMockQueryBuilder();
    updateQb.execute.mockResolvedValueOnce({ affected: 0, raw: [] });
    usageRepo.createQueryBuilder
      .mockImplementationOnce(() => insertQb)
      .mockImplementationOnce(() => updateQb);
    usageRepo.findOne.mockResolvedValue({ whatsapp_messages_used: 100 });

    await expect(
      service.sendTemplateMessage(TENANT, 'tpl-1', {
        toWaId: '966500000000',
      } as any),
    ).rejects.toMatchObject({ code: ErrorCode.USAGE_LIMIT_EXCEEDED });
    expect(messaging.sendAdmittedTemplate).not.toHaveBeenCalled();
  });
});

describe('WhatsappExecutionService — messaging audit 2026-11-06 (MSG-04 / MSG-05)', () => {
  const build = async (sendResult: object) => {
    const logs = createMockRepository();
    logs.create.mockImplementation((v: object) => ({ ...v }));
    logs.save.mockImplementation(async (v: object) => ({ id: 'log-1', ...v }));
    const customers = createMockRepository();
    customers.findOne.mockResolvedValue({
      id: 'c1',
      phone: '+966500000001',
      marketing_opt_in: true,
    });
    const accounts = createMockRepository();
    accounts.update.mockResolvedValue({ affected: 1 });
    const moduleRef = await Test.createTestingModule({
      providers: [
        WhatsappExecutionService,
        { provide: getRepositoryToken(NotificationLog), useValue: logs },
        {
          provide: getRepositoryToken(WhatsappContact),
          useValue: createMockRepository(),
        },
        { provide: getRepositoryToken(Customer), useValue: customers },
        { provide: getRepositoryToken(WhatsappAccount), useValue: accounts },
        {
          provide: WhatsappMessageRouter,
          useValue: { resolveForSend: jest.fn().mockResolvedValue(ACCOUNT) },
        },
        {
          provide: WhatsappTemplateService,
          useValue: {
            getSendableTemplate: jest.fn().mockResolvedValue(TEMPLATE),
            refresh: jest.fn(),
          },
        },
        {
          provide: WhatsappMessagingService,
          useValue: {
            sendAdmittedTemplate: jest.fn().mockResolvedValue(sendResult),
          },
        },
        { provide: QueueService, useValue: {} },
        {
          provide: UsageService,
          useValue: {
            incrementIfWithinLimit: jest
              .fn()
              .mockResolvedValue({ applied: true, used: 0, limit: 9 }),
            release: jest.fn(),
          },
        },
        { provide: TenantContextService, useValue: new TenantContextService() },
        {
          provide: SubscriptionService,
          useValue: { assertBillableActionAllowed: jest.fn() },
        },
      ],
    }).compile();
    return { service: moduleRef.get(WhatsappExecutionService), accounts };
  };

  it('Meta 190 (token expired/revoked) marks a CONNECTED account EXPIRED so sends stop', async () => {
    const { service, accounts } = await build({
      success: false,
      error: '401: token',
      errorCode: 190,
    });
    const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
      customerId: 'c1',
    } as any);
    expect(res.status).toBe('FAILED');
    expect(accounts.update).toHaveBeenCalledWith(
      { id: 'acc-1', tenant: { id: TENANT }, connection_status: 'CONNECTED' },
      { connection_status: 'EXPIRED' },
    );
  });

  it('any other failure leaves the account alone', async () => {
    const { service, accounts } = await build({
      success: false,
      error: 'x',
      errorCode: 131026,
    });
    await service.sendTemplateMessage(TENANT, 'tpl-1', {
      customerId: 'c1',
    } as any);
    expect(accounts.update).not.toHaveBeenCalled();
  });

  it('passes an ambiguous provider outcome through to the caller', async () => {
    const { service } = await build({
      success: false,
      error: 'Meta API timeout',
      ambiguous: true,
    });
    const res = await service.sendTemplateMessage(TENANT, 'tpl-1', {
      customerId: 'c1',
    } as any);
    expect(res).toMatchObject({ status: 'FAILED', ambiguous: true });
  });
});
