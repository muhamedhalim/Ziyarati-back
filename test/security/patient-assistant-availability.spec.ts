/**
 * The patient-facing ZiyaraBooking assistant is available for EVERY listed clinic, whatever the clinic's
 * billing state - and the clinic's own (dashboard) AI is still governed by its subscription.
 *
 * Incident 2026-12-09. The assistant itself had already been decoupled from clinic billing (it runs in
 * the platform's Guest Discovery tenant - `edb861a5`), yet on a clinic page it still failed for any
 * clinic without operational access: the SUB-18 lock erased such a clinic from the whole patient
 * journey, so its page 404'd, `select/clinic` 404'd and the assistant ran with no clinic context. Owner
 * decision ("visible, booking off"): the clinic stays visible and is the assistant's context; only an
 * online BOOKING is refused (ONLINE_BOOKING_UNAVAILABLE).
 *
 * Real app, real Postgres, real HTTP, real socket.io, production's billing lock forced ON (PAID). The
 * completion and embedding providers are scripted doubles (no network, no cost). Proves, per state
 * (PAID / exhausted AI quota / FREE-tier plan / running trial / no subscription / expired / suspended /
 * grace expired):
 *   - the clinic page answers 200, and flags booking only where the clinic has access;
 *   - the guest selects the clinic and gets an AI reply over a real socket, two turns in a row, with
 *     the clinic's identity and the right booking guidance in the provider's system prompt;
 *   - the clinic's AI_TOKENS usage is untouched (the platform guest tenant pays);
 *   - the booking pipeline refuses a locked clinic with ONLINE_BOOKING_UNAVAILABLE.
 * And, unchanged: a clinic's staff AI is refused without a subscription; an injected tenant/clinic in
 * the socket payload changes nothing; an unlisted clinic is still a 404.
 */
import request from 'supertest';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';

import {
  buildAiAuditHarness,
  type AiAuditHarness,
} from './fixtures/ai-audit-harness';
import { AI_EVENT } from '../../src/modules/ai-realtime/ai-events.constants';
import { AiRealtimeGateway } from '../../src/modules/ai-realtime/ai-realtime.gateway';
import { AiOrchestratorService } from '../../src/modules/ai-orchestrator/ai-orchestrator.service';
import { AccessControlService } from '../../src/modules/subscription-billing/access-control.service';
import { FeatureKey } from '../../src/modules/subscription-billing/feature-registry';
import { PublicDiscoveryAccessService } from '../../src/modules/public-discovery/public-discovery-access.service';
import { BillingModeService } from '../../src/modules/subscription-billing/billing-mode.service';
import { GUEST_DISCOVERY_TENANT_SLUG } from '../../src/common/tenancy/system-tenants';
import { currentPeriodMonth } from '../../src/modules/subscription-billing/usage-metric';

const API = '/api/v1';
const RUN = randomUUID().slice(0, 8);
const STATES = [
  'PAID',
  'QUOTA',
  'FREETIER',
  'TRIAL',
  'NOSUB',
  'EXPIRED',
  'SUSPENDED',
  'GRACEEXP',
] as const;
type State = (typeof STATES)[number];
const LOCKED: ReadonlySet<State> = new Set([
  'NOSUB',
  'EXPIRED',
  'SUSPENDED',
  'GRACEEXP',
]);

interface Clinic {
  state: State;
  tenantId: string;
  slug: string;
  name: string;
  branchId: string;
}

/** A guest exactly as the ZiyaraBooking widget is one: a guest_token cookie, then the /ai socket. */
class Guest {
  /** Every cookie the backend set (guest_token AND the booking-session cookie), like a browser. */
  private readonly jar = new Map<string, string>();
  conversationId?: string;
  socket?: ClientSocket;
  constructor(
    private readonly http: () => request.Agent | ReturnType<typeof request>,
    private readonly baseUrl: string,
  ) {}

  async post(path: string, body: unknown = {}) {
    const cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await (this.http() as ReturnType<typeof request>)
      .post(`${API}${path}`)
      .set('Cookie', cookie)
      .send(body as object);
    for (const c of (res.headers['set-cookie'] as unknown as
      | string[]
      | undefined) ?? []) {
      const pair = c.split(';')[0];
      const i = pair.indexOf('=');
      this.jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }

  async connect(): Promise<void> {
    const token = decodeURIComponent(this.jar.get('guest_token') ?? '');
    this.socket = ioClient(`${this.baseUrl}/ai`, {
      auth: { token },
      transports: ['websocket'],
      forceNew: true,
    });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no ai:connected')), 10_000);
      this.socket!.on(AI_EVENT.CONNECTED, () => {
        clearTimeout(t);
        resolve();
      });
      this.socket!.on('connect_error', (e: Error) => {
        clearTimeout(t);
        reject(e);
      });
    });
  }

  /** One turn: resolves with the reply, or with the error code the widget would render. */
  turn(
    content: string,
    extra: Record<string, unknown> = {},
  ): Promise<{ ok: true; reply: string } | { ok: false; code: string }> {
    return new Promise((resolve, reject) => {
      const s = this.socket!;
      const t = setTimeout(
        () => reject(new Error(`turn timed out: ${content}`)),
        20_000,
      );
      // The reply is STREAMED (ai:token deltas); ai:done only closes the turn.
      let streamed = '';
      const token = (p: { delta?: string }) => {
        streamed += p?.delta ?? '';
      };
      s.on(AI_EVENT.TOKEN, token);
      const done = (p: {
        aiConversationId?: string;
        message?: { content?: string };
        content?: string;
      }) => {
        clearTimeout(t);
        s.off(AI_EVENT.ERROR, fail);
        s.off(AI_EVENT.TOKEN, token);
        if (p.aiConversationId) this.conversationId = p.aiConversationId;
        resolve({
          ok: true,
          reply: p.message?.content ?? p.content ?? streamed,
        });
      };
      const fail = (p: { code: string }) => {
        clearTimeout(t);
        s.off(AI_EVENT.DONE, done);
        s.off(AI_EVENT.TOKEN, token);
        resolve({ ok: false, code: p.code });
      };
      s.once(AI_EVENT.DONE, done);
      s.once(AI_EVENT.ERROR, fail);
      s.emit(AI_EVENT.MESSAGE, {
        content,
        channel: 'WEBSITE',
        aiConversationId: this.conversationId,
        language: 'en',
        ...extra,
      });
    });
  }

  close() {
    this.socket?.close();
  }
}

describe('Patient assistant availability is independent of the clinic’s billing (incident 2026-12-09)', () => {
  let harness: AiAuditHarness;
  let baseUrl: string;
  const clinics = {} as Record<State, Clinic>;
  const priorLock = process.env.BILLING_MODE_LOCK_IN_TEST;
  const http = () => request(harness.app.getHttpServer());
  const db = () => harness.dataSource;
  const aiTokensOf = async (tenantId: string): Promise<number> =>
    Number(
      (
        await db().query(
          `SELECT COALESCE(SUM(ai_tokens_used), 0)::int AS n FROM subscription_usage WHERE tenant_id::text = $1 AND period_month = $2`,
          [tenantId, currentPeriodMonth()],
        )
      )[0]?.n ?? 0,
    );

  async function seedClinic(state: State, cityId: string): Promise<Clinic> {
    const slug = `paa-${state.toLowerCase()}-${RUN}`;
    const name = `PAA-${state}-${RUN}`;
    const [{ id: t }] = await db().query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active)
       VALUES ($1, $2, $3, 'APPROVED', true) RETURNING id`,
      [name, slug, `${slug}@example.test`],
    );
    await db().query(
      `INSERT INTO tenant_settings (tenant_id, public_booking_enabled) VALUES ($1, true)`,
      [t],
    );
    const [{ id: b }] = await db().query(
      `INSERT INTO branches ("tenantId", name, city_id, is_active, timezone) VALUES ($1, $2, $3, true, 'Asia/Riyadh') RETURNING id`,
      [t, `${name} Main`, cityId],
    );
    await db().query(
      `INSERT INTO services ("tenantId", name, duration_minutes, base_price, is_active, public_slug)
       VALUES ($1, 'General consultation', 30, '100.00', true, $2)`,
      [t, `consult-${slug}`],
    );
    const plan = async (
      price = '99.00',
      maxAi: number | null = null,
      freeTier = false,
    ) =>
      (
        await db().query(
          `INSERT INTO subscription_plans (name, price, billing_cycle, is_active, is_custom, max_ai_tokens, is_public_free_tier)
           VALUES ($1, $2, 'MONTHLY', true, false, $3, $4) RETURNING id`,
          [`PAA ${state} ${RUN}`, price, maxAi, freeTier],
        )
      )[0].id as string;
    const sub = async (planId: string, status: string, ends: string) =>
      (
        await db().query(
          `INSERT INTO subscriptions ("tenantId", "planId", status, starts_at, ends_at, auto_renew)
           VALUES ($1, $2, $3, now() - interval '400 days', ${ends}, true) RETURNING id`,
          [t, planId, status],
        )
      )[0].id as string;
    const future = `now() + interval '300 days'`;
    if (state === 'PAID') await sub(await plan(), 'ACTIVE', future);
    if (state === 'QUOTA') {
      const sid = await sub(await plan('99.00', 1000), 'ACTIVE', future);
      await db().query(
        `INSERT INTO subscription_usage (tenant_id, subscription_id, period_month, ai_tokens_used) VALUES ($1, $2, $3, 1000)`,
        [t, sid, currentPeriodMonth()],
      );
    }
    if (state === 'FREETIER')
      await sub(await plan('0.00', 0, true), 'ACTIVE', future);
    if (state === 'TRIAL')
      await db().query(
        `UPDATE tenants SET trial_started_at = now() - interval '1 day', trial_ends_at = now() + interval '13 days' WHERE id = $1`,
        [t],
      );
    if (state === 'EXPIRED')
      await sub(await plan(), 'ACTIVE', `now() - interval '200 days'`);
    if (state === 'SUSPENDED') await sub(await plan(), 'SUSPENDED', future);
    if (state === 'GRACEEXP')
      await sub(await plan(), 'GRACE_EXPIRED', `now() - interval '60 days'`);
    return { state, tenantId: t, slug, name, branchId: b };
  }

  beforeAll(async () => {
    // Production's billing posture: locked to PAID (platform-billing.constants `isBillingModeLocked`).
    process.env.BILLING_MODE_LOCK_IN_TEST = 'true';
    harness = await buildAiAuditHarness();
    await harness.app.listen(0);
    baseUrl = `http://127.0.0.1:${(harness.app.getHttpServer().address() as AddressInfo).port}`;
    expect(await harness.app.get(BillingModeService).isPaidMode()).toBe(true);

    const [{ id: cityId }] = await db().query(
      `INSERT INTO cities (name_ar, name_en) VALUES ($1, $1) RETURNING id`,
      [`PAA city ${RUN}`],
    );
    for (const s of STATES) clinics[s] = await seedClinic(s, cityId);
    await harness.app.get(PublicDiscoveryAccessService).refresh();
  }, 180_000);

  afterAll(async () => {
    if (priorLock === undefined) delete process.env.BILLING_MODE_LOCK_IN_TEST;
    else process.env.BILLING_MODE_LOCK_IN_TEST = priorLock;
    const ids = Object.values(clinics).map((c) => c.tenantId);
    if (harness && ids.length) {
      const q = (sql: string) =>
        db()
          .query(sql, [ids])
          .catch(() => undefined);
      await q(
        `DELETE FROM ai_messages WHERE ai_conversation_id IN (SELECT id FROM ai_conversations WHERE "tenantId" = ANY($1::uuid[]))`,
      );
      await q(
        `DELETE FROM subscription_usage WHERE tenant_id::text = ANY($1::text[])`,
      );
      await q(`DELETE FROM subscriptions WHERE "tenantId" = ANY($1::uuid[])`);
      await q(
        `DELETE FROM public_discovery_locked WHERE tenant_id = ANY($1::uuid[])`,
      );
      await q(`DELETE FROM services WHERE "tenantId" = ANY($1::uuid[])`);
      await q(`DELETE FROM branches WHERE "tenantId" = ANY($1::uuid[])`);
      await q(`DELETE FROM tenant_settings WHERE tenant_id = ANY($1::uuid[])`);
      await q(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`);
      await db()
        .query(`DELETE FROM subscription_plans WHERE name LIKE $1`, [
          `PAA % ${RUN}`,
        ])
        .catch(() => undefined);
    }
    await harness?.close();
  }, 60_000);

  /** The system prompt the provider received on its most recent call. */
  const lastSystemPrompt = (): string => {
    const reqs = harness.provider.capturedRequests;
    const last = reqs[reqs.length - 1];
    return (last?.messages ?? [])
      .filter((m) => m.role === 'system')
      .map((m) =>
        typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      )
      .join('\n');
  };

  it.each(STATES)(
    '%s clinic: page visible, assistant answers twice with the clinic as context, clinic quota untouched',
    async (state) => {
      const c = clinics[state];
      const locked = LOCKED.has(state);

      // The page the patient is on.
      const page = await http().get(
        `${API}/public/discovery/marketplace/clinics/${c.slug}`,
      );
      expect(page.status).toBe(200);
      expect((page.body?.data ?? page.body).bookingAvailable).toBe(!locked);

      const quotaBefore = await aiTokensOf(c.tenantId);
      const guest = new Guest(http as never, baseUrl);
      try {
        expect((await guest.post('/public/guest/session')).status).toBe(200);
        const session = await guest.post('/public/booking/session');
        expect(session.status).toBe(200);
        guest.conversationId = (
          session.body?.data ?? session.body
        ).conversationId;
        // The widget's "ask about this clinic": select/clinic must succeed for EVERY listed clinic.
        expect(
          (
            await guest.post('/public/booking/select/clinic', {
              clinicId: c.tenantId,
            })
          ).status,
        ).toBe(200);

        await guest.connect();
        harness.provider.reset();
        harness.provider.script([
          { content: `first answer about ${c.name}` },
          { content: `second answer about ${c.name}` },
        ]);

        const first = await guest.turn('Tell me about this clinic');
        expect(first).toEqual({
          ok: true,
          reply: `first answer about ${c.name}`,
        });
        const system = lastSystemPrompt();
        expect(system).toContain(`clinic: ${c.name}`);
        if (locked) {
          expect(system).toContain('clinic online booking: NOT AVAILABLE');
          expect(system).not.toContain('CONFIRMED by the database');
        } else {
          expect(system).toContain(
            'clinic bookability: CONFIRMED by the database',
          );
        }
        // Never the clinic's billing state in a prompt an anonymous visitor is answered from.
        // (The fixture's own name says which state it is, so it is removed before looking.)
        expect(system.split(c.name).join('')).not.toMatch(
          /subscription|billing|grace|quota/i,
        );

        const second = await guest.turn('And can I book here?');
        expect(second).toEqual({
          ok: true,
          reply: `second answer about ${c.name}`,
        });
        expect(harness.provider.callCount).toBe(2);
      } finally {
        guest.close();
      }

      // The patient assistant never consumes the clinic's subscription AI tokens.
      expect(await aiTokensOf(c.tenantId)).toBe(quotaBefore);
    },
    60_000,
  );

  it('the platform guest tenant, not any clinic, pays for those turns', async () => {
    const [{ id }] = await db().query(
      `SELECT id FROM tenants WHERE slug = $1`,
      [GUEST_DISCOVERY_TENANT_SLUG],
    );
    expect(await aiTokensOf(id)).toBeGreaterThan(0);
  });

  it.each(STATES)(
    '%s clinic: the booking pipeline is open only when the clinic has access',
    async (state) => {
      const guest = new Guest(http as never, baseUrl);
      await guest.post('/public/guest/session');
      await guest.post('/public/booking/session');
      expect(
        (
          await guest.post('/public/booking/select/clinic', {
            clinicId: clinics[state].tenantId,
          })
        ).status,
      ).toBe(200);
      const res = await guest.post('/public/booking/select/branch', {
        branchId: clinics[state].branchId,
      });
      if (LOCKED.has(state)) {
        expect(res.status).toBe(409);
        expect(JSON.stringify(res.body)).toContain(
          'ONLINE_BOOKING_UNAVAILABLE',
        );
        expect(JSON.stringify(res.body)).not.toMatch(
          /subscription|billing|grace|trial/i,
        );
      } else {
        expect(res.status).toBe(200);
      }
    },
    30_000,
  );

  it('the clinic’s OWN (dashboard) AI is still refused without a subscription, and still allowed with one', async () => {
    const access = harness.app.get(AccessControlService);
    for (const s of LOCKED) {
      expect(
        (await access.resolve(clinics[s].tenantId, FeatureKey.AI_ASSISTANT))
          .allowed,
      ).toBe(false);
    }
    // The real gateway gate, as a staff socket of a locked clinic: refused, nothing executes.
    const gateway = harness.app.get(AiRealtimeGateway);
    const orchestrator = harness.app.get(AiOrchestratorService);
    const spy = jest.spyOn(orchestrator, 'handleStream');
    const emit = jest.fn();
    const staffSocket = {
      data: {
        tenantId: clinics.NOSUB.tenantId,
        user: {
          id: randomUUID(),
          tenantId: clinics.NOSUB.tenantId,
          guest: false,
        },
      },
      emit,
      join: jest.fn(),
      to: jest.fn(() => ({ emit: jest.fn() })),
    } as never;
    await gateway.onMessage(staffSocket, {
      content: 'dashboard question',
      channel: 'DASHBOARD',
    } as never);
    expect(spy).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(
      AI_EVENT.ERROR,
      expect.objectContaining({ code: 'FORBIDDEN' }),
    );
    spy.mockRestore();
    // The guest tenant itself is the only one the billing rules do not describe.
    const [{ id: guestTenant }] = await db().query(
      `SELECT id FROM tenants WHERE slug = $1`,
      [GUEST_DISCOVERY_TENANT_SLUG],
    );
    expect(
      (await access.resolve(guestTenant, FeatureKey.AI_ASSISTANT)).allowed,
    ).toBe(true);
  });

  it('a tenant/clinic smuggled into the socket payload changes nothing; an unlisted clinic is still a 404', async () => {
    const guest = new Guest(http as never, baseUrl);
    try {
      await guest.post('/public/guest/session');
      const session = await guest.post('/public/booking/session');
      guest.conversationId = (
        session.body?.data ?? session.body
      ).conversationId;
      await guest.post('/public/booking/select/clinic', {
        clinicId: clinics.NOSUB.tenantId,
      });
      await guest.connect();
      harness.provider.reset();
      harness.provider.script([{ content: 'ok' }]);
      const r = await guest.turn('hello', {
        tenantId: clinics.PAID.tenantId,
        selectedClinicId: clinics.PAID.tenantId,
        sessionPatch: { selectedClinicId: clinics.PAID.tenantId },
      });
      expect(r.ok).toBe(true);
      const system = lastSystemPrompt();
      expect(system).toContain(`clinic: ${clinics.NOSUB.name}`);
      expect(system).not.toContain(clinics.PAID.name);
    } finally {
      guest.close();
    }

    // Opted out of public booking: not listed, not selectable — locked or not.
    await db().query(
      `UPDATE tenant_settings SET public_booking_enabled = false WHERE tenant_id = $1`,
      [clinics.EXPIRED.tenantId],
    );
    try {
      const other = new Guest(http as never, baseUrl);
      await other.post('/public/guest/session');
      await other.post('/public/booking/session');
      expect(
        (
          await other.post('/public/booking/select/clinic', {
            clinicId: clinics.EXPIRED.tenantId,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await http().get(
            `${API}/public/discovery/marketplace/clinics/${clinics.EXPIRED.slug}`,
          )
        ).status,
      ).toBe(404);
    } finally {
      await db().query(
        `UPDATE tenant_settings SET public_booking_enabled = true WHERE tenant_id = $1`,
        [clinics.EXPIRED.tenantId],
      );
    }
  }, 60_000);
});
