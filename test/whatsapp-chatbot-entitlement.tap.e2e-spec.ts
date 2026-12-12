/**
 * WhatsApp chatbot entitlement, end to end (2026-12-12): real HTTP, real
 * Postgres + Redis, the real webhook → policy → AI engine → reply chain. Only
 * Meta, Tap and the AI provider are doubles.
 *
 * ROOT CAUSE pinned here: a plan sells WhatsApp with `max_whatsapp_numbers` and
 * AI with `max_ai_tokens`, but `ai.assistant` ships default-off and the token
 * allowance did not include it. A clinic connected its number and was then
 * refused "your plan does not include this" when switching the chatbot on.
 *
 * Every clinic below is an ORDINARY subscriber with no feature grant unless the
 * test says otherwise.
 */
// MUST be first: these set the Meta and Tap env before AppModule reads it.
import './utils/tap-e2e-env.setup';
import './utils/tap-e2e-recurring.setup';
import { TEST_META_ENV } from './utils/whatsapp-meta-env-configured.setup';

import { randomUUID } from 'node:crypto';
import request from 'supertest';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  signWebhookBody,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  createSubscribedOwnerFixture,
  seedUsage,
  setPaidMode,
  resetBillingMode,
  type PlanLimits,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { TapSandbox, settle } from './utils/tap-e2e';
import { ScriptedAiProvider } from './security/fixtures/scripted-ai-provider';
import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { AI_COMPLETION_PROVIDERS } from '../src/modules/ai/providers/ai-provider.interface';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { FreeAccessOverrideService } from '../src/modules/subscription-billing/free-access-override.service';
import { PlatformSubscriptionAdminService } from '../src/modules/subscription-billing/platform-subscription-admin.service';
import { WhatsappWebhookService } from '../src/modules/whatsapp/whatsapp-webhook.service';
import { TenantService } from '../src/modules/tenant/tenant.service';
import { SubscriptionStatus } from '../src/entities/enums';

const API = '/api/v1';
const REPLY = 'chatbot-e2e-reply';

describe('WhatsApp chatbot entitlement — ordinary subscribers, real Postgres + Redis', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  const ai = new ScriptedAiProvider();

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const data = (res: request.Response) => res.body.data ?? res.body;
  const invalidate = (tenantId: string) =>
    e2e.app.get(AccessControlService).invalidate(tenantId);

  type Clinic = { tenantId: string; token: string };

  /** A plan selling exactly these allowances; NO per-clinic grant. */
  const clinicOn = (
    label: string,
    limits: PlanLimits,
    features: string[] = [],
  ): Promise<SubscribedOwnerFixture> =>
    createSubscribedOwnerFixture(e2e, label, limits, features);
  const withAi = (numbers: number): PlanLimits => ({
    max_whatsapp_numbers: numbers,
    max_ai_tokens: '1000000',
  });

  const waba = (c: Clinic, i: number) => `waba-bot-${c.tenantId}-${i}`;
  const connect = (c: Clinic, i: number) =>
    http()
      .post(`${API}/whatsapp/onboarding/complete`)
      .set(...authHeader(c.token))
      .send({ code: 'auth-code', wabaId: waba(c, i) });

  const setBot = (c: Clinic, botEnabled: boolean) =>
    http()
      .patch(`${API}/tenants/me/settings`)
      .set(...authHeader(c.token))
      .send({ botEnabled });
  const botEnabled = async (c: Clinic): Promise<boolean> =>
    data(
      await http()
        .get(`${API}/tenants/me/settings`)
        .set(...authHeader(c.token)),
    ).bot_enabled;

  const effective = async (c: Clinic) => {
    const res = await http()
      .get(`${API}/feature-flags/effective`)
      .set(...authHeader(c.token));
    expect(res.status).toBe(200);
    const rows = data(res).features ?? data(res);
    return (key: string) =>
      rows.find((f: { featureKey: string }) => f.featureKey === key);
  };

  /**
   * A patient texts the clinic's number: a signed Meta webhook, then the worker
   * entry point. Returns what the AI provider and Meta were asked to do.
   */
  const inbound = async (c: Clinic, text = 'hello') => {
    const provider = e2e.whatsappProvider.sendSession;
    provider.mockClear();
    ai.reset();
    ai.script({ content: REPLY });
    const wamid = `wamid.${randomUUID()}`;
    const from = `9665${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
    const payload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: waba(c, 1),
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: `phone-${waba(c, 1)}` },
                contacts: [{ wa_id: from, profile: { name: 'Patient' } }],
                messages: [
                  {
                    from,
                    id: wamid,
                    timestamp: `${Math.floor(Date.now() / 1000)}`,
                    type: 'text',
                    text: { body: text },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const res = await http()
      .post(`${API}/whatsapp/webhooks/events`)
      .set('Content-Type', 'application/json')
      .set(
        'X-Hub-Signature-256',
        signWebhookBody(payload, TEST_META_ENV.META_APP_SECRET),
      )
      .send(payload);
    expect(res.status).toBeLessThan(300);
    await e2e.app.get(WhatsappWebhookService).processEvent(data(res).id);

    const stored = (
      await db().query(
        `SELECT count(*)::int AS n FROM messages WHERE "tenantId" = $1 AND content = $2`,
        [c.tenantId, text],
      )
    )[0].n;
    return {
      stored: stored as number,
      modelCalls: ai.callCount,
      sent: provider.mock.calls.map((call) => JSON.stringify(call)),
    };
  };
  const expectAiReply = async (c: Clinic, text: string) => {
    const r = await inbound(c, text);
    expect(r.modelCalls).toBe(1);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toContain(REPLY);
  };
  const expectSilence = async (c: Clinic, text: string) => {
    const r = await inbound(c, text);
    expect(r.stored).toBeGreaterThan(0); // staff still see it
    expect(r.modelCalls).toBe(0);
    expect(r.sent).toHaveLength(0);
  };

  beforeAll(async () => {
    e2e = await createE2eApp((b) =>
      b
        .overrideProvider(TapApiClient)
        .useValue(tap.asClient())
        .overrideProvider(AI_COMPLETION_PROVIDERS)
        .useValue([ai]),
    );
    await setPaidMode(e2e);
  }, 90_000);

  afterAll(async () => {
    await settle();
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  describe.each([1, 2])('a plan with %i number(s) and AI tokens', (numbers) => {
    let c: SubscribedOwnerFixture;
    beforeAll(async () => {
      c = await clinicOn(`bot-${numbers}`, withAi(numbers));
    });

    it('connects every number it sells and refuses the next', async () => {
      for (let i = 1; i <= numbers; i++) {
        expect((await connect(c, i)).status).toBe(200);
      }
      expect((await connect(c, numbers + 1)).status).toBe(422);
    });

    it('reports the chatbot available, and connecting did not change the switch', async () => {
      const row = await effective(c);
      expect(row('ai.assistant')).toMatchObject({
        available: true,
        planIncluded: true,
        enabled: true,
        blockedReason: null,
      });
      expect(row('whatsapp')).toMatchObject({ available: true });
    });

    it('switches off, then on; the bot replies only while on', async () => {
      expect((await setBot(c, false)).status).toBe(200);
      await expectSilence(c, `off-${numbers}-a`);

      expect((await setBot(c, true)).status).toBe(200);
      expect(await botEnabled(c)).toBe(true);
      await expectAiReply(c, `on-${numbers}-a`);

      expect((await setBot(c, false)).status).toBe(200);
      await expectSilence(c, `off-${numbers}-b`);
      expect((await setBot(c, true)).status).toBe(200);
      await expectAiReply(c, `on-${numbers}-b`);
    });

    it('meters the turn against the plan and stops at the token quota', async () => {
      const used = (
        await db().query(
          `SELECT ai_tokens_used FROM subscription_usage WHERE tenant_id = $1`,
          [c.tenantId],
        )
      )[0]?.ai_tokens_used;
      expect(Number(used)).toBeGreaterThan(0);

      await seedUsage(
        e2e,
        c.tenantId,
        c.subscriptionId,
        'ai_tokens_used',
        1_000_000,
      );
      const r = await inbound(c, `quota-${numbers}`);
      expect(r.modelCalls).toBe(0);
      expect(r.sent.join()).not.toContain(REPLY);

      const row = await effective(c);
      expect(row('ai.assistant')).toMatchObject({
        available: true,
        usage: expect.objectContaining({ remaining: 0 }),
      });
      // The switch stays the owner's: a full quota does not flip it.
      expect(await botEnabled(c)).toBe(true);
    });

    it('opens nothing the plan does not sell', async () => {
      const row = await effective(c);
      for (const key of [
        'campaigns',
        'ai.batch_processing',
        'ai.data_residency',
        'nphies',
      ]) {
        expect(row(key)).toMatchObject({ available: false });
      }
    });
  });

  describe.each([
    ['sells 0 AI tokens', { max_whatsapp_numbers: 1, max_ai_tokens: '0' }],
    ['never decided its AI tokens', { max_whatsapp_numbers: 1 }],
  ] as [string, PlanLimits][])(
    'a plan with WhatsApp that %s',
    (_label, limits) => {
      let c: SubscribedOwnerFixture;
      beforeAll(async () => {
        c = await clinicOn(`noai-${randomUUID().slice(0, 4)}`, limits);
        expect((await connect(c, 1)).status).toBe(200);
      });

      it('says so before and after connecting', async () => {
        const row = await effective(c);
        expect(row('whatsapp')).toMatchObject({ available: true });
        expect(row('ai.assistant')).toMatchObject({ available: false });
      });

      it('refuses switching the chatbot on, directly over the API', async () => {
        expect((await setBot(c, false)).status).toBe(200);
        const on = await setBot(c, true);
        expect(on.status).toBe(403);
        expect(on.body.code).toBe('FEATURE_NOT_IN_PLAN');
        expect(await botEnabled(c)).toBe(false);
      });

      it('never replies, even with the stored switch on', async () => {
        await db().query(
          `UPDATE tenant_settings SET bot_enabled = true WHERE tenant_id = $1`,
          [c.tenantId],
        );
        await expectSilence(c, 'noai-hello');
      });

      it('keeps the AI assistant routes closed', async () => {
        const res = await http()
          .get(`${API}/ai/memory`)
          .set(...authHeader(c.token));
        expect(res.status).toBe(403);
      });
    },
  );

  describe('other access paths', () => {
    it('a plan declaring unlimited AI tokens includes the chatbot', async () => {
      const c = await clinicOn('bot-unl', { max_whatsapp_numbers: 1 });
      await db().query(
        `UPDATE subscription_plans SET limit_declarations = '{"max_ai_tokens":"unlimited"}' WHERE id = $1`,
        [c.planId],
      );
      invalidate(c.tenantId);
      expect((await setBot(c, false)).status).toBe(200);
      expect((await setBot(c, true)).status).toBe(200);
    });

    it('an existing super-admin grant still works on a plan without AI', async () => {
      const c = await clinicOn(
        'bot-grant',
        { max_whatsapp_numbers: 1, max_ai_tokens: '0' },
        ['ai.assistant'],
      );
      await setBot(c, false);
      expect((await setBot(c, true)).status).toBe(200);
    });

    it('running trial and admin free access include it', async () => {
      const trial: OwnerFixture = await createOwnerFixture(e2e, 'bot-trial');
      await db().query(
        `UPDATE tenants SET trial_started_at = now(), trial_ends_at = now() + interval '14 days' WHERE id = $1`,
        [trial.tenantId],
      );
      invalidate(trial.tenantId);
      await setBot(trial, false);
      expect((await setBot(trial, true)).status).toBe(200);

      const free = await clinicOn('bot-free', {
        max_whatsapp_numbers: 1,
        max_ai_tokens: '0',
      });
      await e2e.app
        .get(FreeAccessOverrideService)
        .grant(free.tenantId, { durationDays: 30, reason: 'e2e bot' } as never);
      invalidate(free.tenantId);
      await setBot(free, false);
      expect((await setBot(free, true)).status).toBe(200);
    });

    it('a plan assigned later unlocks the chatbot without waiting for the cache', async () => {
      const donor = await clinicOn('bot-donor', withAi(1));
      const c = await createOwnerFixture(e2e, 'bot-assign');
      await db().query(
        `INSERT INTO tenant_settings (tenant_id, bot_enabled) VALUES ($1, false)`,
        [c.tenantId],
      );
      // Warm the cache with the refusal first.
      expect((await setBot(c, true)).status).toBe(403);
      await e2e.app
        .get(PlatformSubscriptionAdminService)
        .assign(
          c.tenantId,
          { planId: donor.planId, reason: 'e2e bot' } as never,
          undefined,
        );
      expect((await setBot(c, true)).status).toBe(200);
    });
  });

  describe('billing and security rules still outrank the plan', () => {
    const connected = async (label: string) => {
      const c = await clinicOn(label, withAi(1));
      expect((await connect(c, 1)).status).toBe(200);
      return c;
    };
    const refusedEverywhere = async (c: SubscribedOwnerFixture) => {
      invalidate(c.tenantId);
      await db().query(
        `INSERT INTO tenant_settings (tenant_id, bot_enabled) VALUES ($1, false)
         ON CONFLICT (tenant_id) DO UPDATE SET bot_enabled = false`,
        [c.tenantId],
      );
      expect((await setBot(c, true)).status).toBe(403);
      await db().query(
        `UPDATE tenant_settings SET bot_enabled = true WHERE tenant_id = $1`,
        [c.tenantId],
      );
      await expectSilence(c, `refused-${randomUUID().slice(0, 6)}`);
    };

    it.each([
      SubscriptionStatus.SUSPENDED,
      SubscriptionStatus.GRACE_EXPIRED,
      SubscriptionStatus.CANCELLED,
    ])('subscription %s', async (status) => {
      const c = await connected(`bot-${status.toLowerCase()}`);
      await db().query(
        `UPDATE subscriptions SET status = $2, ends_at = now() - interval '90 days' WHERE id = $1`,
        [c.subscriptionId, status],
      );
      await refusedEverywhere(c);
    });

    it('AI administratively suspended for the clinic', async () => {
      const c = await connected('bot-fsusp');
      await db().query(
        `INSERT INTO feature_flags ("tenantId", feature_key, is_enabled, is_suspended, source)
         VALUES ($1, 'ai.assistant', false, true, 'PLATFORM_ADMIN')`,
        [c.tenantId],
      );
      await refusedEverywhere(c);
    });

    it('suspended clinic', async () => {
      const c = await connected('bot-csusp');
      await e2e.app.get(TenantService).suspend(c.tenantId, c.userId, 'e2e bot');
      invalidate(c.tenantId);
      await expectSilence(c, 'csusp-hello');
      expect((await setBot(c, false)).status).toBeGreaterThanOrEqual(200);
    });

    it("one clinic's plan gives another nothing", async () => {
      const a = await clinicOn('bot-iso-a', withAi(1));
      const b = await clinicOn('bot-iso-b', {
        max_whatsapp_numbers: 1,
        max_ai_tokens: '0',
      });
      expect((await effective(a))('ai.assistant').available).toBe(true);
      expect((await effective(b))('ai.assistant').available).toBe(false);
    });
  });
});
