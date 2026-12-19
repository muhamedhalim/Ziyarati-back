/**
 * Booking chatbot stability and platform cost, through the real gateway and real
 * Postgres (2026-12-18 audit).
 *
 *  - A public booking runs from the first message to a confirmed appointment
 *    without losing context, and every AI cost row of it is PLATFORM-paid: the
 *    clinic's plan meter, its CLINIC ledger rows and its usage roll-up do not move.
 *  - What the ledger records equals what the provider reported, round by round.
 *  - Re-sending the same request (a client retry after its own timeout) replays
 *    the saved answer: no second provider call, no second ledger row.
 *  - A second turn on a conversation that is still answering is told to wait
 *    (AI_TURN_IN_PROGRESS) instead of running in parallel.
 *  - A first message learns its new conversation id before the answer.
 */
import { randomUUID } from 'node:crypto';

import {
  AVAILABILITY_HORIZON_DAYS,
  bootAudit,
  fakeSocket,
  firstFullDay,
  GuestSession,
  type AuditRuntime,
} from './fixtures/audit-runtime';
import { newIdNumber } from '../utils/patient-identity';
import {
  ReactiveProvider,
  scriptedToolCall,
  lastToolResult,
} from './fixtures/reactive-provider';
import { AiRealtimeGateway } from '../../src/modules/ai-realtime/ai-realtime.gateway';
import type { AuthenticatedUser } from '../../src/modules/auth/interfaces/authenticated-user.interface';
import type {
  AiCompletionChunk,
  AiCompletionProvider,
  AiCompletionRequest,
  AiCompletionResult,
} from '../../src/modules/ai/providers/ai-provider.interface';

/** A provider whose answer waits for `release()`: a turn that is still running. */
function gatedProvider() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const provider: AiCompletionProvider = {
    name: 'gated-stub',
    supports: () => true,
    async complete(_r: AiCompletionRequest): Promise<AiCompletionResult> {
      calls += 1;
      await gate;
      return {
        content: 'slow answer',
        model: 'gated',
        promptTokens: 10,
        completionTokens: 5,
      } as AiCompletionResult;
    },
    async *stream(_r: AiCompletionRequest): AsyncIterable<AiCompletionChunk> {
      calls += 1;
      await gate;
      yield {
        delta: 'slow answer',
        done: true,
        model: 'gated',
        usage: { promptTokens: 10, completionTokens: 5 },
      };
    },
  };
  return { provider, release: () => release(), calls: () => calls };
}

/** Usage the reactive provider reports for every round (see reactive-provider.ts). */
const ROUND_TOKENS = 15;

describe('booking chatbot: turn lifecycle and platform cost', () => {
  let rt: AuditRuntime;
  let reactive: ReactiveProvider;
  const q = (sql: string, p: unknown[] = []) =>
    rt.harness.dataSource.query(sql, p);

  beforeAll(async () => {
    rt = await bootAudit();
    reactive = new ReactiveProvider();
    rt.use(reactive);
  }, 180_000);
  afterAll(async () => {
    await rt?.close();
  }, 60_000);

  async function step(
    g: GuestSession,
    tool: string,
    args: Record<string, unknown>,
  ) {
    reactive.setHandler((req) =>
      req.messages.some((m) => m.role === 'tool' && m.name === tool)
        ? { content: 'ok' }
        : { toolCalls: [scriptedToolCall(tool, args)] },
    );
    const typed =
      tool === 'book_public_appointment' ? `my ID is ${newIdNumber()}` : '';
    const turn = await g.say(`(audit) ${tool} ${typed}`);
    expect(turn.errors).toEqual([]);
    return { turn, result: lastToolResult(reactive.capturedRequests, tool) };
  }

  /** One raw gateway turn, with full control over the frame (idempotency key included). */
  async function rawTurn(
    user: AuthenticatedUser,
    body: Record<string, unknown>,
  ) {
    const gateway = rt.harness.app.get(AiRealtimeGateway);
    const socket = fakeSocket(user);
    await rt.tenantCtx.run(async () => {
      rt.tenantCtx.setPrincipal(user);
      return gateway.onMessage(socket, body as never);
    });
    return socket.emitted;
  }

  const clinicMeter = async (tenantId: string) =>
    Number(
      (
        await q(
          `SELECT COALESCE(SUM(ai_tokens_used::numeric),0) AS n FROM subscription_usage WHERE tenant_id = $1`,
          [tenantId],
        )
      )[0].n,
    );
  const clinicLedger = async (tenantId: string) =>
    Number(
      (
        await q(
          `SELECT COALESCE(SUM(input_tokens + output_tokens + embedding_tokens),0) AS n
           FROM ai_cost_entries WHERE tenant_id = $1 AND cost_owner = 'CLINIC'`,
          [tenantId],
        )
      )[0].n,
    );
  const clinicUsageLog = async (tenantId: string) =>
    Number(
      (
        await q(
          `SELECT COALESCE(SUM(total_tokens),0) AS n FROM ai_usage_logs WHERE "tenantId" = $1`,
          [tenantId],
        )
      )[0].n,
    );

  it('a public booking completes end to end; its AI cost is the platform’s, and the ledger equals what the provider reported', async () => {
    const { full } = rt.seed;
    const before = {
      meter: await clinicMeter(full.tenantId),
      ledger: await clinicLedger(full.tenantId),
      usageLog: await clinicUsageLog(full.tenantId),
    };
    const g = await GuestSession.start(rt);
    await step(g, 'select_clinic', { clinicId: full.tenantId });
    const conversationId = g.conversationId;
    expect(conversationId).toBeTruthy();
    await step(g, 'select_branch', { branchId: full.branchId });
    await step(g, 'select_service', { serviceIds: [full.serviceIds.cleaning] });
    await step(g, 'select_doctor', { staffId: full.doctorStaffIds.omar });
    const avail = (
      await step(g, 'search_public_availability', {
        branchId: full.branchId,
        staffId: full.doctorStaffIds.omar,
        daysAhead: AVAILABILITY_HORIZON_DAYS,
      })
    ).result;
    const slot = firstFullDay(
      avail.days as Array<{ date: string; slots: Array<{ startAt: string }> }>,
      avail,
    ).slots[0].startAt as string;
    await step(g, 'select_slot', { startAt: slot });
    const { turn, result } = await step(g, 'book_public_appointment', {
      fullName: 'Lifecycle Guest',
      phone: '966500700913',
      hasInsurance: false,
    });

    // No context lost: every turn stayed on ONE conversation, and the booking landed.
    expect(g.conversationId).toBe(conversationId);
    expect(result.success).toBe(true);
    const done = turn.raw.find((e) => e.event === 'ai:done')?.payload;
    expect(done.bookingConfirmation.appointmentId).toBe(result.appointmentId);

    // Platform cost: nothing moved on the clinic.
    expect(await clinicMeter(full.tenantId)).toBe(before.meter);
    expect(await clinicLedger(full.tenantId)).toBe(before.ledger);
    expect(await clinicUsageLog(full.tenantId)).toBe(before.usageLog);
    const owners = await q(
      `SELECT cost_owner, request_kind, COUNT(*)::int AS rows,
              COALESCE(SUM(input_tokens + output_tokens),0)::int AS tokens
         FROM ai_cost_entries WHERE ai_conversation_id = $1 GROUP BY 1, 2`,
      [conversationId],
    );
    expect(
      owners.every((r: { cost_owner: string }) => r.cost_owner === 'PLATFORM'),
    ).toBe(true);

    // Accuracy: every CHAT row holds exactly what its provider round reported
    // (10 prompt + 5 completion), and a tool turn records one row per round.
    const chatRows = await q(
      `SELECT input_tokens, output_tokens FROM ai_cost_entries
        WHERE ai_conversation_id = $1 AND request_kind = 'CHAT' AND success`,
      [conversationId],
    );
    // 7 messages, each a tool round + an answer round.
    expect(chatRows).toHaveLength(14);
    expect(
      chatRows.every(
        (r: { input_tokens: number; output_tokens: number }) =>
          r.input_tokens === 10 && r.output_tokens === 5,
      ),
    ).toBe(true);
    const chat = owners.find(
      (r: { request_kind: string }) => r.request_kind === 'CHAT',
    );
    expect(chat.tokens).toBe(14 * ROUND_TOKENS);
    const estimated = await q(
      `SELECT COUNT(*)::int AS n FROM ai_cost_entries WHERE ai_conversation_id = $1 AND usage_estimated`,
      [conversationId],
    );
    expect(estimated[0].n).toBe(0);
  });

  it('re-sending the same request replays the saved answer: one provider call, one set of ledger rows', async () => {
    const g = await GuestSession.start(rt);
    reactive.setHandler(() => ({ content: 'We open at 9am.' }));
    const first = await g.say('When do you open?');
    const conversationId = g.conversationId!;
    const key = `retry-${randomUUID()}`;

    const calls = reactive.capturedRequests.length;
    const sent = await rawTurn(g.user, {
      content: 'Is Friday open?',
      aiConversationId: conversationId,
      idempotencyKey: key,
    });
    expect(sent.filter((e) => e.event === 'ai:error')).toEqual([]);
    const rowsAfterFirst = (
      await q(
        `SELECT COUNT(*)::int AS n FROM ai_cost_entries WHERE ai_conversation_id = $1`,
        [conversationId],
      )
    )[0].n;
    expect(reactive.capturedRequests.length).toBe(calls + 1);

    // The widget's watchdog fired and the visitor pressed Retry: same key again.
    const again = await rawTurn(g.user, {
      content: 'Is Friday open?',
      aiConversationId: conversationId,
      idempotencyKey: key,
    });
    expect(again.filter((e) => e.event === 'ai:error')).toEqual([]);
    expect(
      again.find((e) => e.event === 'ai:done')?.payload.reply.content,
    ).toBe('We open at 9am.');
    expect(reactive.capturedRequests.length).toBe(calls + 1);
    expect(
      (
        await q(
          `SELECT COUNT(*)::int AS n FROM ai_cost_entries WHERE ai_conversation_id = $1`,
          [conversationId],
        )
      )[0].n,
    ).toBe(rowsAfterFirst);
    expect(first.errors).toEqual([]);
  });

  it('a second turn on a conversation that is still answering is told to wait, not run in parallel', async () => {
    const g = await GuestSession.start(rt);
    reactive.setHandler(() => ({ content: 'hello' }));
    await g.say('hi');
    const conversationId = g.conversationId!;

    const gated = gatedProvider();
    rt.use(gated.provider);
    try {
      const slow = rawTurn(g.user, {
        content: 'first',
        aiConversationId: conversationId,
      });
      // Wait until the first turn is inside the provider call (it holds the conversation).
      for (let i = 0; i < 100 && gated.calls() === 0; i += 1)
        await new Promise((r) => setTimeout(r, 50));
      expect(gated.calls()).toBe(1);
      const second = await rawTurn(g.user, {
        content: 'second',
        aiConversationId: conversationId,
      });
      gated.release();
      const first = await slow;

      expect(
        second.filter((e) => e.event === 'ai:error').map((e) => e.payload.code),
      ).toEqual(['AI_TURN_IN_PROGRESS']);
      expect(second.some((e) => e.event === 'ai:done')).toBe(false);
      expect(
        first.find((e) => e.event === 'ai:done')?.payload.reply.content,
      ).toBe('slow answer');
      expect(gated.calls()).toBe(1);
    } finally {
      rt.use(reactive);
    }
  });

  it('a FIRST message learns its new conversation id before the answer arrives', async () => {
    const g = await GuestSession.start(rt);
    reactive.setHandler(() => ({ content: 'Welcome.' }));
    const emitted = await rawTurn(g.user, {
      content: 'I need a dentist',
      channel: 'WEBSITE',
    });
    const done = emitted.find((e) => e.event === 'ai:done')!.payload;
    const thinkingIds = emitted
      .filter((e) => e.event === 'ai:thinking')
      .map((e) => e.payload.aiConversationId);
    expect(thinkingIds).toEqual([null, done.aiConversationId]);
    const doneAt = emitted.findIndex((e) => e.event === 'ai:done');
    const idAt = emitted.findIndex(
      (e) => e.event === 'ai:thinking' && e.payload.aiConversationId,
    );
    expect(idAt).toBeLessThan(doneAt);
  });
});
