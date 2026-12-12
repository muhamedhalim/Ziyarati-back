import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { WhatsappAiPolicyService } from './whatsapp-ai-policy.service';
import { AI_POLICY_REASON } from './whatsapp-ai-policy.constants';
import { WhatsappAiHoursService } from './whatsapp-ai-hours.service';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { Conversation } from '../../entities/Conversations/Conversation';
import { Customer } from '../../entities/CRM/Customer';
import { AiConversation } from '../../entities/AI Agent/AiConversation';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { FeatureKey } from '../subscription-billing/feature-registry';
import {
  AccessSource,
  QuotaPolicy,
} from '../subscription-billing/tenant-access-decision';
import { MetricsService } from '../../metrics/metrics.service';
import { WhatsappAccountResolver } from './routing/whatsapp-account.resolver';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import {
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';
const SUBJECT = { conversationId: 'conv-1', aiConversationId: 'ai-1' };

describe('WhatsappAiPolicyService', () => {
  let policy: WhatsappAiPolicyService;
  let tenantSettings: MockRepository;
  let conversations: MockRepository;
  let aiConversations: MockRepository;
  let customers: MockRepository;
  let access: { resolve: jest.Mock; shouldBlock: jest.Mock };
  let metrics: { recordWhatsappAiDecision: jest.Mock };
  let hours: { isOpen: jest.Mock };
  let accountResolver: { hasUsableAccount: jest.Mock };

  const granted = (key: FeatureKey | null) => ({
    allowed: true,
    tenantId: TENANT,
    featureKey: key,
    source: AccessSource.FEATURE_OVERRIDE,
    quotaPolicy: QuotaPolicy.UNMETERED_BY_PLAN,
  });
  const refused = (key: FeatureKey | null) => ({
    allowed: false,
    tenantId: TENANT,
    featureKey: key,
    source: AccessSource.DENIED,
    quotaPolicy: QuotaPolicy.BLOCKED,
  });

  beforeEach(async () => {
    tenantSettings = createMockRepository();
    tenantSettings.findOne.mockResolvedValue({ id: 'ts', bot_enabled: true });
    // The clinic has a number that can send unless a test says otherwise.
    accountResolver = { hasUsableAccount: jest.fn().mockResolvedValue(true) };
    conversations = createMockRepository();
    conversations.findOne.mockResolvedValue({ id: 'conv-1', owner_type: 'AI' });
    aiConversations = createMockRepository();
    aiConversations.findOne.mockResolvedValue({ id: 'ai-1', status: 'ACTIVE' });
    customers = createMockRepository();
    customers.findOne.mockResolvedValue({
      id: 'cust-1',
      ai_replies_disabled: false,
    });
    access = {
      resolve: jest.fn(async (_t: string, key: FeatureKey | null) =>
        granted(key),
      ),
      shouldBlock: jest.fn().mockReturnValue(true),
    };
    metrics = { recordWhatsappAiDecision: jest.fn() };
    hours = { isOpen: jest.fn().mockResolvedValue(true) };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        WhatsappAiPolicyService,
        {
          provide: getRepositoryToken(TenantSetting),
          useValue: tenantSettings,
        },
        { provide: getRepositoryToken(Conversation), useValue: conversations },
        {
          provide: getRepositoryToken(AiConversation),
          useValue: aiConversations,
        },
        { provide: getRepositoryToken(Customer), useValue: customers },
        { provide: AccessControlService, useValue: access },
        { provide: MetricsService, useValue: metrics },
        { provide: WhatsappAiHoursService, useValue: hours },
        { provide: WhatsappAccountResolver, useValue: accountResolver },
        { provide: TenantContextService, useValue: new TenantContextService() },
      ],
    }).compile();
    policy = moduleRef.get(WhatsappAiPolicyService);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('answers', () => {
    it('when the clinic is entitled, has the assistant on, and nobody has taken over', async () => {
      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        {
          allowed: true,
        },
      );
    });

    it('for a clinic with no settings row yet — the column default is on', async () => {
      tenantSettings.findOne.mockResolvedValue(null);

      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        {
          allowed: true,
        },
      );
    });

    it('when the conversation is owned by the AI and the AI session is ACTIVE', async () => {
      conversations.findOne.mockResolvedValue({
        id: 'conv-1',
        owner_type: 'AI',
      });
      aiConversations.findOne.mockResolvedValue({
        id: 'ai-1',
        status: 'ACTIVE',
      });

      await expect(
        policy.evaluate(TENANT, SUBJECT, 'pre_send'),
      ).resolves.toEqual({
        allowed: true,
      });
    });

    it('when nothing is known about the thread — only the clinic-wide rules apply', async () => {
      await expect(policy.evaluate(TENANT, {}, 'pre_ai')).resolves.toEqual({
        allowed: true,
      });
      expect(conversations.findOne).not.toHaveBeenCalled();
      expect(aiConversations.findOne).not.toHaveBeenCalled();
    });
  });

  describe('refuses', () => {
    it('with CLINIC_AI_DISABLED when the clinic switched the assistant off', async () => {
      tenantSettings.findOne.mockResolvedValue({
        id: 'ts',
        bot_enabled: false,
      });

      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        {
          allowed: false,
          reason: AI_POLICY_REASON.CLINIC_AI_DISABLED,
        },
      );
    });

    it.each([
      [
        'the conversation is owned by a person',
        { owner_type: 'HUMAN' },
        { status: 'ACTIVE' },
      ],
      [
        'the AI session is HANDED_OVER',
        { owner_type: 'AI' },
        { status: 'HANDED_OVER' },
      ],
      [
        'both say a person owns it',
        { owner_type: 'HUMAN' },
        { status: 'HANDED_OVER' },
      ],
    ])('with HUMAN_TAKEOVER when %s', async (_name, conv, ai) => {
      conversations.findOne.mockResolvedValue({ id: 'conv-1', ...conv });
      aiConversations.findOne.mockResolvedValue({ id: 'ai-1', ...ai });

      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        {
          allowed: false,
          reason: AI_POLICY_REASON.HUMAN_TAKEOVER,
        },
      );
    });

    it.each([FeatureKey.AI_ASSISTANT, FeatureKey.WHATSAPP])(
      'with FEATURE_DISABLED when "%s" is not granted but the clinic still has platform access',
      async (deniedKey) => {
        access.resolve.mockImplementation(
          async (_t: string, key: FeatureKey | null) =>
            key === deniedKey ? refused(key) : granted(key),
        );

        await expect(
          policy.evaluate(TENANT, SUBJECT, 'pre_ai'),
        ).resolves.toEqual({
          allowed: false,
          reason: AI_POLICY_REASON.FEATURE_DISABLED,
        });
      },
    );

    it('with SUBSCRIPTION_DISABLED when the clinic has no platform access at all', async () => {
      access.resolve.mockImplementation(
        async (_t: string, key: FeatureKey | null) => refused(key),
      );

      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        {
          allowed: false,
          reason: AI_POLICY_REASON.SUBSCRIPTION_DISABLED,
        },
      );
      // The split is made with the authority's own tenant-wide question.
      expect(access.resolve).toHaveBeenCalledWith(TENANT, null);
    });

    it('never lets a clinic setting widen what the plan allows — an enabled clinic without entitlement is refused', async () => {
      tenantSettings.findOne.mockResolvedValue({ id: 'ts', bot_enabled: true });
      access.resolve.mockImplementation(
        async (_t: string, key: FeatureKey | null) =>
          key === FeatureKey.AI_ASSISTANT ? refused(key) : granted(key),
      );

      const decision = await policy.evaluate(TENANT, SUBJECT, 'pre_ai');

      expect(decision.allowed).toBe(false);
    });
  });

  describe('precedence — the first refusal in the documented order is the reported reason', () => {
    it('entitlement outranks the clinic switch and a takeover', async () => {
      access.resolve.mockImplementation(
        async (_t: string, key: FeatureKey | null) =>
          key === FeatureKey.AI_ASSISTANT ? refused(key) : granted(key),
      );
      tenantSettings.findOne.mockResolvedValue({
        id: 'ts',
        bot_enabled: false,
      });
      conversations.findOne.mockResolvedValue({
        id: 'conv-1',
        owner_type: 'HUMAN',
      });

      await expect(
        policy.evaluate(TENANT, SUBJECT, 'pre_ai'),
      ).resolves.toMatchObject({
        reason: AI_POLICY_REASON.FEATURE_DISABLED,
      });
      // …and nothing further was read once it was refused.
      expect(tenantSettings.findOne).not.toHaveBeenCalled();
      expect(conversations.findOne).not.toHaveBeenCalled();
    });

    it('the clinic switch outranks a takeover', async () => {
      tenantSettings.findOne.mockResolvedValue({
        id: 'ts',
        bot_enabled: false,
      });
      conversations.findOne.mockResolvedValue({
        id: 'conv-1',
        owner_type: 'HUMAN',
      });

      await expect(
        policy.evaluate(TENANT, SUBJECT, 'pre_ai'),
      ).resolves.toMatchObject({
        reason: AI_POLICY_REASON.CLINIC_AI_DISABLED,
      });
    });
  });

  describe('ACCESS_POLICY_MODE=shadow', () => {
    it('records the denial but does not enforce it, exactly as at every other enforcement point', async () => {
      access.resolve.mockImplementation(
        async (_t: string, key: FeatureKey | null) => refused(key),
      );
      access.shouldBlock.mockReturnValue(false);

      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        {
          allowed: true,
        },
      );
      expect(access.shouldBlock).toHaveBeenCalledWith(
        expect.objectContaining({ allowed: false }),
        { surface: 'webhook', detail: 'whatsapp.inbound.aiReply' },
      );
    });
  });

  describe('scoping', () => {
    it("reads only THIS clinic's settings, conversation and AI session", async () => {
      await policy.evaluate(TENANT, SUBJECT, 'pre_ai');

      expect(tenantSettings.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { tenant: { id: TENANT } } }),
      );
      expect(conversations.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'conv-1', tenant: { id: TENANT } },
        }),
      );
      expect(aiConversations.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'ai-1', tenant: { id: TENANT } },
        }),
      );
    });

    it('a thread of another clinic is not found, so it can never make this clinic look handed over', async () => {
      // The tenant-scoped lookup returns nothing for a foreign id.
      conversations.findOne.mockResolvedValue(null);
      aiConversations.findOne.mockResolvedValue(null);

      await expect(
        policy.evaluate(
          TENANT,
          { conversationId: 'foreign', aiConversationId: 'foreign-ai' },
          'pre_ai',
        ),
      ).resolves.toEqual({ allowed: true });
    });
  });

  describe('freshness — a decision is only as good as the moment it is taken', () => {
    it('sees a takeover that happened between the pre-AI and pre-send checks', async () => {
      conversations.findOne
        .mockResolvedValueOnce({ id: 'conv-1', owner_type: 'AI' })
        .mockResolvedValueOnce({ id: 'conv-1', owner_type: 'HUMAN' });

      const before = await policy.evaluate(TENANT, SUBJECT, 'pre_ai');
      const after = await policy.evaluate(TENANT, SUBJECT, 'pre_send');

      expect(before.allowed).toBe(true);
      expect(after).toEqual({
        allowed: false,
        reason: AI_POLICY_REASON.HUMAN_TAKEOVER,
      });
      expect(conversations.findOne).toHaveBeenCalledTimes(2);
    });

    it('sees the clinic switching the assistant off mid-turn', async () => {
      tenantSettings.findOne
        .mockResolvedValueOnce({ id: 'ts', bot_enabled: true })
        .mockResolvedValueOnce({ id: 'ts', bot_enabled: false });

      expect((await policy.evaluate(TENANT, SUBJECT, 'pre_ai')).allowed).toBe(
        true,
      );
      expect(await policy.evaluate(TENANT, SUBJECT, 'pre_send')).toMatchObject({
        allowed: false,
        reason: AI_POLICY_REASON.CLINIC_AI_DISABLED,
      });
    });
  });

  describe('fails CLOSED when an input cannot be read', () => {
    beforeEach(() =>
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
    );

    it.each([
      [
        'entitlement',
        () => access.resolve.mockRejectedValue(new Error('db down')),
      ],
      [
        'the clinic switch',
        () => tenantSettings.findOne.mockRejectedValue(new Error('db down')),
      ],
      [
        'the conversation',
        () => conversations.findOne.mockRejectedValue(new Error('db down')),
      ],
      [
        'the AI session',
        () => aiConversations.findOne.mockRejectedValue(new Error('db down')),
      ],
    ])('when %s cannot be read', async (_name, breakIt) => {
      breakIt();

      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        {
          allowed: false,
          reason: AI_POLICY_REASON.POLICY_READ_FAILED,
        },
      );
    });

    it('logs the failure at ERROR level and does not throw', async () => {
      tenantSettings.findOne.mockRejectedValue(new Error('db down'));
      const errorSpy = jest.spyOn(Logger.prototype, 'error');

      await policy.evaluate(TENANT, SUBJECT, 'pre_ai');

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('fail closed'),
      );
    });
  });

  describe('observability', () => {
    it('logs one WHATSAPP_AI_DECISION line per refusal — reason, stage, tenant and conversation, nothing else', async () => {
      const logSpy = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);
      tenantSettings.findOne.mockResolvedValue({
        id: 'ts',
        bot_enabled: false,
      });

      await policy.evaluate(TENANT, SUBJECT, 'pre_send');

      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(logSpy.mock.calls[0][0]).toMatch(
        /WHATSAPP_AI_DECISION decision=SKIP reason=CLINIC_AI_DISABLED stage=pre_send tenant=t1 conversation=conv-1$/,
      );
    });

    it('writes a "-" when there is no conversation yet', async () => {
      const logSpy = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);
      tenantSettings.findOne.mockResolvedValue({
        id: 'ts',
        bot_enabled: false,
      });

      await policy.evaluate(TENANT, {}, 'pre_ai');

      expect(logSpy.mock.calls[0][0]).toContain('conversation=-');
    });

    it('does not log an allowed decision', async () => {
      const logSpy = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);

      await policy.evaluate(TENANT, SUBJECT, 'pre_ai');

      expect(logSpy).not.toHaveBeenCalled();
    });

    it('counts every decision with a closed label set — never a tenant or a contact', async () => {
      tenantSettings.findOne
        .mockResolvedValueOnce({ id: 'ts', bot_enabled: true })
        .mockResolvedValueOnce({ id: 'ts', bot_enabled: false });
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

      await policy.evaluate(TENANT, SUBJECT, 'pre_ai');
      await policy.evaluate(TENANT, SUBJECT, 'pre_send');

      expect(metrics.recordWhatsappAiDecision).toHaveBeenNthCalledWith(
        1,
        'ALLOW',
        'ALLOWED',
        'pre_ai',
      );
      expect(metrics.recordWhatsappAiDecision).toHaveBeenNthCalledWith(
        2,
        'SKIP',
        'CLINIC_AI_DISABLED',
        'pre_send',
      );
    });

    it('never logs a phone number, a message, or a credential', async () => {
      const spies = (['debug', 'log', 'warn', 'error'] as const).map((level) =>
        jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
      );
      tenantSettings.findOne.mockResolvedValueOnce({
        id: 'ts',
        bot_enabled: false,
      });
      conversations.findOne.mockRejectedValueOnce(new Error('boom'));

      await policy.evaluate(TENANT, SUBJECT, 'pre_ai');
      access.resolve.mockRejectedValueOnce(new Error('boom'));
      await policy.evaluate(TENANT, SUBJECT, 'pre_send');

      const logged = spies
        .flatMap((spy) => spy.mock.calls)
        .map((call) => call.map(String).join(' '))
        .join('\n');
      // The only identifiers it may carry are the ones the caller passed.
      expect(logged).toMatch(/tenant=t1/);
      expect(logged).not.toMatch(/\d{9,}/); // no phone-number-shaped value
    });
  });

  /**
   * P1c — patient-level and conversation-level controls. Defaults must be
   * invisible: a clinic that never touched them gets exactly the old decision.
   */
  describe('patient and conversation controls', () => {
    const FUTURE = () => new Date(Date.now() + 10 * 60_000);
    const PAST = () => new Date(Date.now() - 10 * 60_000);
    const conv = (over: Record<string, unknown> = {}) => ({
      id: 'conv-1',
      owner_type: 'AI',
      ai_mode: 'DEFAULT',
      ai_paused_until: null,
      customer: { id: 'cust-1' },
      ...over,
    });
    const reasonOf = async (
      subject: object = SUBJECT,
      stage: 'pre_ai' | 'pre_send' = 'pre_ai',
    ) => {
      const d = await policy.evaluate(TENANT, subject, stage);
      return d.allowed ? 'ALLOWED' : d.reason;
    };

    beforeEach(() => conversations.findOne.mockResolvedValue(conv()));

    it('answers with every control at its default', async () => {
      expect(await reasonOf()).toBe('ALLOWED');
    });

    it('treats ENABLED like DEFAULT — it only matters once the assignment mode exists', async () => {
      conversations.findOne.mockResolvedValue(conv({ ai_mode: 'ENABLED' }));
      expect(await reasonOf()).toBe('ALLOWED');
    });

    describe('conversation paused by staff', () => {
      it('refuses with CONVERSATION_AI_DISABLED', async () => {
        conversations.findOne.mockResolvedValue(conv({ ai_mode: 'DISABLED' }));
        expect(await reasonOf()).toBe('CONVERSATION_AI_DISABLED');
      });

      it('does not touch the conversation ownership — a paused thread is not a handover', async () => {
        conversations.findOne.mockResolvedValue(
          conv({ ai_mode: 'DISABLED', owner_type: 'AI' }),
        );
        const d = await policy.evaluate(TENANT, SUBJECT, 'pre_ai');
        expect(d).toEqual({
          allowed: false,
          reason: 'CONVERSATION_AI_DISABLED',
        });
      });
    });

    describe('patient excluded', () => {
      it('refuses with PATIENT_AI_DISABLED, taking the patient from the conversation', async () => {
        customers.findOne.mockResolvedValue({
          id: 'cust-1',
          ai_replies_disabled: true,
        });
        expect(await reasonOf()).toBe('PATIENT_AI_DISABLED');
        expect(customers.findOne).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'cust-1', tenant: { id: TENANT } },
          }),
        );
      });

      it('uses the patient the caller names when there is one', async () => {
        customers.findOne.mockResolvedValue({
          id: 'cust-9',
          ai_replies_disabled: true,
        });
        expect(await reasonOf({ ...SUBJECT, customerId: 'cust-9' })).toBe(
          'PATIENT_AI_DISABLED',
        );
        expect(customers.findOne).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'cust-9', tenant: { id: TENANT } },
          }),
        );
      });

      it('still applies when no thread is known, as long as the patient is', async () => {
        customers.findOne.mockResolvedValue({
          id: 'cust-9',
          ai_replies_disabled: true,
        });
        expect(await reasonOf({ customerId: 'cust-9' })).toBe(
          'PATIENT_AI_DISABLED',
        );
        expect(conversations.findOne).not.toHaveBeenCalled();
      });

      it('keeps a deleted patient excluded — an exclusion is not undone by deleting the record', async () => {
        await reasonOf();
        expect(customers.findOne).toHaveBeenCalledWith(
          expect.objectContaining({ withDeleted: true }),
        );
      });

      it("never reads another clinic's patient: the lookup is tenant-scoped, and a foreign id finds nothing", async () => {
        customers.findOne.mockResolvedValue(null);
        expect(await reasonOf({ customerId: 'foreign-cust' })).toBe('ALLOWED');
        expect(customers.findOne).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'foreign-cust', tenant: { id: TENANT } },
          }),
        );
      });

      it('does not exclude a patient who is not flagged', async () => {
        customers.findOne.mockResolvedValue({
          id: 'cust-1',
          ai_replies_disabled: false,
        });
        expect(await reasonOf()).toBe('ALLOWED');
      });
    });

    describe('automatic takeover window (ai_paused_until)', () => {
      it('refuses with HUMAN_TAKEOVER while the deadline is in the future', async () => {
        conversations.findOne.mockResolvedValue(
          conv({ ai_paused_until: FUTURE() }),
        );
        expect(await reasonOf()).toBe('HUMAN_TAKEOVER');
      });

      it('answers again once the deadline has passed — there is no timer, so nothing to clean up', async () => {
        conversations.findOne.mockResolvedValue(
          conv({ ai_paused_until: PAST() }),
        );
        expect(await reasonOf()).toBe('ALLOWED');
      });

      it('a deadline arriving between the pre-AI and pre-send checks stops the reply', async () => {
        conversations.findOne
          .mockResolvedValueOnce(conv())
          .mockResolvedValueOnce(conv({ ai_paused_until: FUTURE() }));
        expect(await reasonOf(SUBJECT, 'pre_ai')).toBe('ALLOWED');
        expect(await reasonOf(SUBJECT, 'pre_send')).toBe('HUMAN_TAKEOVER');
      });

      it('expires by the clock alone: the same row flips from refused to allowed as time passes', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
          jest.setSystemTime(new Date('2030-01-01T10:00:00Z'));
          const until = new Date('2030-01-01T10:30:00Z');
          conversations.findOne.mockResolvedValue(
            conv({ ai_paused_until: until }),
          );
          expect(await reasonOf()).toBe('HUMAN_TAKEOVER');

          jest.setSystemTime(new Date('2030-01-01T10:29:59Z'));
          expect(await reasonOf()).toBe('HUMAN_TAKEOVER');
          jest.setSystemTime(new Date('2030-01-01T10:30:01Z'));
          expect(await reasonOf()).toBe('ALLOWED');
        } finally {
          jest.useRealTimers();
        }
      });
    });

    describe('precedence: clinic → patient → conversation → takeover', () => {
      it('the clinic switch outranks a patient exclusion', async () => {
        tenantSettings.findOne.mockResolvedValue({
          id: 'ts',
          bot_enabled: false,
        });
        customers.findOne.mockResolvedValue({
          id: 'cust-1',
          ai_replies_disabled: true,
        });
        expect(await reasonOf()).toBe('CLINIC_AI_DISABLED');
      });

      it('a patient exclusion outranks a paused conversation and a takeover', async () => {
        customers.findOne.mockResolvedValue({
          id: 'cust-1',
          ai_replies_disabled: true,
        });
        conversations.findOne.mockResolvedValue(
          conv({
            ai_mode: 'DISABLED',
            owner_type: 'HUMAN',
            ai_paused_until: FUTURE(),
          }),
        );
        expect(await reasonOf()).toBe('PATIENT_AI_DISABLED');
      });

      it('a paused conversation outranks a takeover', async () => {
        conversations.findOne.mockResolvedValue(
          conv({
            ai_mode: 'DISABLED',
            owner_type: 'HUMAN',
            ai_paused_until: FUTURE(),
          }),
        );
        expect(await reasonOf()).toBe('CONVERSATION_AI_DISABLED');
      });

      it('entitlement outranks all of them and nothing more is read', async () => {
        access.resolve.mockImplementation(
          async (_t: string, key: FeatureKey | null) =>
            key === FeatureKey.AI_ASSISTANT ? refused(key) : granted(key),
        );
        customers.findOne.mockResolvedValue({
          id: 'cust-1',
          ai_replies_disabled: true,
        });
        expect(await reasonOf()).toBe('FEATURE_DISABLED');
        expect(customers.findOne).not.toHaveBeenCalled();
        expect(conversations.findOne).not.toHaveBeenCalled();
      });
    });

    it('fails closed when the patient cannot be read', async () => {
      customers.findOne.mockRejectedValue(new Error('db down'));
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      expect(await reasonOf()).toBe('POLICY_READ_FAILED');
    });

    it('fails closed when the conversation cannot be read', async () => {
      conversations.findOne.mockRejectedValue(new Error('db down'));
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      expect(await reasonOf()).toBe('POLICY_READ_FAILED');
    });

    describe('explain — the staff-facing read of the same decision', () => {
      it('returns the same answer without counting a patient message the AI declined', async () => {
        conversations.findOne.mockResolvedValue(conv({ ai_mode: 'DISABLED' }));
        const logSpy = jest
          .spyOn(Logger.prototype, 'log')
          .mockImplementation(() => undefined);

        const d = await policy.explain(TENANT, { conversationId: 'conv-1' });

        expect(d).toEqual({
          allowed: false,
          reason: 'CONVERSATION_AI_DISABLED',
        });
        expect(metrics.recordWhatsappAiDecision).not.toHaveBeenCalled();
        expect(logSpy).not.toHaveBeenCalled();
      });

      it('finds a HANDED_OVER session by its link when the caller only knows the thread', async () => {
        aiConversations.findOne.mockResolvedValue({
          id: 'ai-7',
          status: 'HANDED_OVER',
        });

        const d = await policy.explain(TENANT, { conversationId: 'conv-1' });

        expect(d).toEqual({ allowed: false, reason: 'HUMAN_TAKEOVER' });
        expect(aiConversations.findOne).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              conversation: { id: 'conv-1' },
              tenant: { id: TENANT },
              status: 'HANDED_OVER',
            },
          }),
        );
      });

      it('the hot path never does that extra lookup', async () => {
        await policy.evaluate(TENANT, { conversationId: 'conv-1' }, 'pre_ai');
        expect(aiConversations.findOne).not.toHaveBeenCalled();
      });
    });
  });

  describe('a stored message with no resolvable thread (Step 9)', () => {
    it('fails closed: the pause/takeover/assignment rules cannot be checked', async () => {
      await expect(
        policy.evaluate(
          TENANT,
          { conversationId: null, aiConversationId: 'ai-1' },
          'pre_ai',
        ),
      ).resolves.toEqual({ allowed: false, reason: 'NO_CONVERSATION' });
      expect(metrics.recordWhatsappAiDecision).toHaveBeenCalledWith(
        'SKIP',
        'NO_CONVERSATION',
        'pre_ai',
      );
    });

    it('also at the last moment before the send', async () => {
      const d = await policy.evaluate(
        TENANT,
        { conversationId: null },
        'pre_send',
      );
      expect(d).toEqual({ allowed: false, reason: 'NO_CONVERSATION' });
    });

    it('keeps the clinic-wide reason when that is what refuses first', async () => {
      tenantSettings.findOne.mockResolvedValue({
        id: 'ts',
        bot_enabled: false,
      });
      const d = await policy.evaluate(
        TENANT,
        { conversationId: null },
        'pre_ai',
      );
      expect(d).toEqual({ allowed: false, reason: 'CLINIC_AI_DISABLED' });
    });

    it('does not touch the message-could-not-be-stored path (no thread known: id omitted)', async () => {
      await expect(policy.evaluate(TENANT, {}, 'pre_ai')).resolves.toEqual({
        allowed: true,
      });
    });
  });

  describe('phase 2 — schedule and assignment modes', () => {
    const settings = (over: Record<string, unknown>) =>
      tenantSettings.findOne.mockResolvedValue({
        id: 'ts',
        bot_enabled: true,
        ...over,
      });

    it('defaults (no modes on the row) change nothing and never read the hours', async () => {
      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        { allowed: true },
      );
      expect(hours.isOpen).not.toHaveBeenCalled();
    });

    it('ALWAYS / ALL explicitly: allowed, hours not read', async () => {
      settings({ ai_schedule_mode: 'ALWAYS', ai_assignment_mode: 'ALL' });
      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        { allowed: true },
      );
      expect(hours.isOpen).not.toHaveBeenCalled();
    });

    it.each([
      ['WORKING_HOURS', true, true],
      ['WORKING_HOURS', false, false],
      ['OUTSIDE_WORKING_HOURS', true, false],
      ['OUTSIDE_WORKING_HOURS', false, true],
    ])(
      '%s while the clinic is open=%s → allowed=%s',
      async (mode, open, allowed) => {
        settings({ ai_schedule_mode: mode });
        hours.isOpen.mockResolvedValue(open);

        const d = await policy.evaluate(TENANT, SUBJECT, 'pre_ai');

        expect(d).toEqual(
          allowed
            ? { allowed: true }
            : {
                allowed: false,
                reason: AI_POLICY_REASON.OUTSIDE_ALLOWED_HOURS,
              },
        );
      },
    );

    it.each(['WORKING_HOURS', 'OUTSIDE_WORKING_HOURS'])(
      '%s with NO working hours configured does not apply — the AI is not silently switched off',
      async (mode) => {
        settings({ ai_schedule_mode: mode });
        hours.isOpen.mockResolvedValue(null);

        await expect(
          policy.evaluate(TENANT, SUBJECT, 'pre_ai'),
        ).resolves.toEqual({ allowed: true });
      },
    );

    it("judges the thread's own branch, else its number's branch, else the whole clinic", async () => {
      settings({ ai_schedule_mode: 'WORKING_HOURS' });

      conversations.findOne.mockResolvedValue({
        id: 'conv-1',
        owner_type: 'AI',
        branch: { id: 'b-thread' },
        whatsapp_account: { id: 'a', branch: { id: 'b-number' } },
      });
      await policy.evaluate(TENANT, SUBJECT, 'pre_ai');
      expect(hours.isOpen).toHaveBeenLastCalledWith(TENANT, 'b-thread');

      conversations.findOne.mockResolvedValue({
        id: 'conv-1',
        owner_type: 'AI',
        whatsapp_account: { id: 'a', branch: { id: 'b-number' } },
      });
      await policy.evaluate(TENANT, SUBJECT, 'pre_ai');
      expect(hours.isOpen).toHaveBeenLastCalledWith(TENANT, 'b-number');

      conversations.findOne.mockResolvedValue({
        id: 'conv-1',
        owner_type: 'AI',
        whatsapp_account: { id: 'a', branch: null },
      });
      await policy.evaluate(TENANT, SUBJECT, 'pre_ai');
      expect(hours.isOpen).toHaveBeenLastCalledWith(TENANT, null);
    });

    it('fails CLOSED when the hours cannot be read', async () => {
      settings({ ai_schedule_mode: 'WORKING_HOURS' });
      hours.isOpen.mockRejectedValue(new Error('db down'));
      jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        { allowed: false, reason: AI_POLICY_REASON.POLICY_READ_FAILED },
      );
    });

    it('ASSIGNED_ONLY refuses a conversation that is not assigned to the AI', async () => {
      settings({ ai_assignment_mode: 'ASSIGNED_ONLY' });
      conversations.findOne.mockResolvedValue({
        id: 'conv-1',
        owner_type: 'AI',
        ai_mode: 'DEFAULT',
      });

      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        { allowed: false, reason: AI_POLICY_REASON.NOT_ASSIGNED_TO_AI },
      );
    });

    it('ASSIGNED_ONLY allows a conversation staff assigned to the AI (ENABLED)', async () => {
      settings({ ai_assignment_mode: 'ASSIGNED_ONLY' });
      conversations.findOne.mockResolvedValue({
        id: 'conv-1',
        owner_type: 'AI',
        ai_mode: 'ENABLED',
      });

      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        { allowed: true },
      );
    });

    it('ASSIGNED_ONLY with no thread known refuses — nothing was assigned', async () => {
      settings({ ai_assignment_mode: 'ASSIGNED_ONLY' });

      await expect(policy.evaluate(TENANT, {}, 'pre_ai')).resolves.toEqual({
        allowed: false,
        reason: AI_POLICY_REASON.NOT_ASSIGNED_TO_AI,
      });
    });

    it('ENABLED lifts ONLY the assignment rule: clinic off, patient excluded, takeover and schedule still refuse', async () => {
      const enabled = { id: 'conv-1', owner_type: 'AI', ai_mode: 'ENABLED' };

      settings({ bot_enabled: false, ai_assignment_mode: 'ASSIGNED_ONLY' });
      conversations.findOne.mockResolvedValue(enabled);
      expect(await policy.evaluate(TENANT, SUBJECT, 'pre_ai')).toEqual({
        allowed: false,
        reason: AI_POLICY_REASON.CLINIC_AI_DISABLED,
      });

      settings({ ai_assignment_mode: 'ASSIGNED_ONLY' });
      customers.findOne.mockResolvedValue({
        id: 'cust-1',
        ai_replies_disabled: true,
      });
      expect(
        await policy.evaluate(
          TENANT,
          { ...SUBJECT, customerId: 'cust-1' },
          'pre_ai',
        ),
      ).toEqual({
        allowed: false,
        reason: AI_POLICY_REASON.PATIENT_AI_DISABLED,
      });
      customers.findOne.mockResolvedValue({
        id: 'cust-1',
        ai_replies_disabled: false,
      });

      conversations.findOne.mockResolvedValue({
        ...enabled,
        owner_type: 'HUMAN',
      });
      expect(await policy.evaluate(TENANT, SUBJECT, 'pre_ai')).toEqual({
        allowed: false,
        reason: AI_POLICY_REASON.HUMAN_TAKEOVER,
      });
      conversations.findOne.mockResolvedValue(enabled);

      settings({
        ai_schedule_mode: 'WORKING_HOURS',
        ai_assignment_mode: 'ASSIGNED_ONLY',
      });
      hours.isOpen.mockResolvedValue(false);
      expect(await policy.evaluate(TENANT, SUBJECT, 'pre_ai')).toEqual({
        allowed: false,
        reason: AI_POLICY_REASON.OUTSIDE_ALLOWED_HOURS,
      });
    });

    it('precedence: takeover is reported before the schedule, the schedule before assignment', async () => {
      settings({
        ai_schedule_mode: 'WORKING_HOURS',
        ai_assignment_mode: 'ASSIGNED_ONLY',
      });
      hours.isOpen.mockResolvedValue(false);
      conversations.findOne.mockResolvedValue({
        id: 'conv-1',
        owner_type: 'HUMAN',
        ai_mode: 'DEFAULT',
      });
      expect(await policy.evaluate(TENANT, SUBJECT, 'pre_ai')).toEqual({
        allowed: false,
        reason: AI_POLICY_REASON.HUMAN_TAKEOVER,
      });

      conversations.findOne.mockResolvedValue({
        id: 'conv-1',
        owner_type: 'AI',
        ai_mode: 'DEFAULT',
      });
      expect(await policy.evaluate(TENANT, SUBJECT, 'pre_ai')).toEqual({
        allowed: false,
        reason: AI_POLICY_REASON.OUTSIDE_ALLOWED_HOURS,
      });
    });

    it('is re-evaluated at pre_send with a fresh read: closing time arriving mid-turn stops the reply', async () => {
      settings({ ai_schedule_mode: 'WORKING_HOURS' });
      hours.isOpen.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      expect(await policy.evaluate(TENANT, SUBJECT, 'pre_ai')).toEqual({
        allowed: true,
      });
      expect(await policy.evaluate(TENANT, SUBJECT, 'pre_send')).toEqual({
        allowed: false,
        reason: AI_POLICY_REASON.OUTSIDE_ALLOWED_HOURS,
      });
    });

    it('explain() reports the new reasons without recording a decision', async () => {
      settings({ ai_assignment_mode: 'ASSIGNED_ONLY' });

      expect(await policy.explain(TENANT, SUBJECT)).toEqual({
        allowed: false,
        reason: AI_POLICY_REASON.NOT_ASSIGNED_TO_AI,
      });
      expect(metrics.recordWhatsappAiDecision).not.toHaveBeenCalled();
    });
  });

  // Settings audit 2026-12-11 (T-08).
  describe('no sendable WhatsApp number', () => {
    it('refuses with NO_SENDABLE_NUMBER when the clinic has no number that can send', async () => {
      accountResolver.hasUsableAccount.mockResolvedValue(false);
      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        {
          allowed: false,
          reason: 'NO_SENDABLE_NUMBER',
        },
      );
      expect(accountResolver.hasUsableAccount).toHaveBeenCalledWith(TENANT);
    });

    it('the clinic switch is reported first (cheaper, and the more useful reason)', async () => {
      accountResolver.hasUsableAccount.mockResolvedValue(false);
      tenantSettings.findOne.mockResolvedValue({
        id: 'ts',
        bot_enabled: false,
      });
      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        {
          allowed: false,
          reason: 'CLINIC_AI_DISABLED',
        },
      );
    });

    it('fails closed when the lookup throws', async () => {
      accountResolver.hasUsableAccount.mockRejectedValue(new Error('db'));
      await expect(policy.evaluate(TENANT, SUBJECT, 'pre_ai')).resolves.toEqual(
        {
          allowed: false,
          reason: 'POLICY_READ_FAILED',
        },
      );
    });
  });
});
