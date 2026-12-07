import { Logger } from '@nestjs/common';
import { Socket } from 'socket.io';

import { AiRealtimeGateway } from './ai-realtime.gateway';
import { AiOrchestratorService } from '../ai-orchestrator/ai-orchestrator.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { HandoverRequestService } from '../ai/handover-request.service';
import { AiConversationAccessService } from '../ai/ai-conversation-access.service';
import { HandoverChatService } from './handover-chat.service';
import { AgentPresenceService } from './agent-presence.service';
import { WsAuthService } from './ws-auth.service';
import { AI_EVENT } from './ai-events.constants';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { FeatureKey } from '../subscription-billing/feature-registry';
import {
  AccessSource,
  QuotaPolicy,
} from '../subscription-billing/tenant-access-decision';
import { AiWsRateLimitService } from './ai-ws-rate-limit.service';
import { ErrorCode } from '../../common/errors/error-code';

/**
 * "المساعد غير متاح حاليًا…" — the public widget renders that copy for exactly
 * two backend codes, FORBIDDEN and NO_ACTIVE_SUBSCRIPTION, and offers ONLY a
 * human (no retry) because those codes mean "this clinic may not use AI".
 *
 * The intermittent report traced to `mayUseAi`: when the entitlement lookup
 * itself THREW (a pool-acquire timeout, a dropped connection — anything
 * transient on the 6+ queries an uncached decision costs), the gateway emitted
 * the same FORBIDDEN as a genuine denial. The decision cache holds successes
 * only (5s), so the very next message usually worked — the assistant flickered
 * between "available" and "not available for this clinic".
 *
 * These cases pin the distinction: a denial stays FORBIDDEN (billing/security
 * rules unchanged), a failure to DECIDE is retried and, if it persists, is a
 * retryable SERVICE_UNAVAILABLE — still fail-closed (no turn runs).
 */
describe('AiRealtimeGateway — AI availability decisions', () => {
  const DISCOVERY = '00000000-0000-4000-8000-00000000d15c';
  const CONV = '00000000-0000-4000-8000-00000000c0a1';

  const allowed = {
    allowed: true,
    tenantId: DISCOVERY,
    featureKey: FeatureKey.AI_ASSISTANT,
    source: AccessSource.ADMIN_FREE_ACCESS,
    quotaPolicy: QuotaPolicy.UNMETERED_ADMIN_GRANT,
  };
  const denied = {
    allowed: false,
    tenantId: DISCOVERY,
    featureKey: FeatureKey.AI_ASSISTANT,
    source: AccessSource.DENIED,
    quotaPolicy: QuotaPolicy.BLOCKED,
    reason:
      'No active subscription, free-access override, or free platform mode',
  };

  let gateway: AiRealtimeGateway;
  let orchestrator: { handleStream: jest.Mock };
  let entitlements: { resolve: jest.Mock; shouldBlock: jest.Mock };
  let logs: { level: string; entry: unknown }[];

  const guestSocket = (overrides: Record<string, unknown> = {}): Socket =>
    ({
      id: 'sock-1',
      data: {
        tenantId: DISCOVERY,
        userId: 'guest-1',
        user: {
          id: 'guest-1',
          tenantId: DISCOVERY,
          roles: [],
          permissions: [],
          guest: true,
        },
        ...overrides,
      },
      handshake: { headers: {}, address: '203.0.113.9' },
      emit: jest.fn(),
      join: jest.fn(),
      disconnect: jest.fn(),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
      rooms: new Set<string>(),
    }) as unknown as Socket;

  const errorsOf = (client: Socket) =>
    (client.emit as jest.Mock).mock.calls
      .filter(([event]) => event === AI_EVENT.ERROR)
      .map(([, payload]) => payload as { code: string; message: string });

  const doneOf = (client: Socket) =>
    (client.emit as jest.Mock).mock.calls.filter(
      ([event]) => event === AI_EVENT.DONE,
    );

  /** The codes the widget renders as "not available for this clinic". */
  const FORBIDDEN_COPY_CODES = [
    ErrorCode.FORBIDDEN,
    ErrorCode.NO_ACTIVE_SUBSCRIPTION,
  ] as string[];

  const availabilityLogs = () =>
    logs
      .map((l) => l.entry as Record<string, unknown>)
      .filter((e) => e && e.event === 'ai.availability.decision');

  beforeEach(() => {
    logs = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((entry: unknown) => {
          logs.push({ level, entry });
        });
    }
    orchestrator = {
      handleStream: jest.fn().mockResolvedValue({
        aiConversationId: CONV,
        reply: { content: 'hi' },
        usage: {},
        streamed: false,
      }),
    };
    entitlements = {
      resolve: jest.fn().mockResolvedValue(allowed),
      shouldBlock: jest.fn().mockReturnValue(true),
    };
    gateway = new AiRealtimeGateway(
      {} as unknown as WsAuthService,
      orchestrator as unknown as AiOrchestratorService,
      new TenantContextService(),
      {
        requestForCustomer: jest.fn().mockResolvedValue({ id: 'h1' }),
        canAgentAccess: jest.fn().mockResolvedValue(false),
      } as unknown as HandoverRequestService,
      {} as unknown as HandoverChatService,
      {} as unknown as AgentPresenceService,
      {
        canAccess: jest.fn().mockResolvedValue(true),
      } as unknown as AiConversationAccessService,
      entitlements as unknown as AccessControlService,
      {
        checkAndRecord: jest.fn().mockResolvedValue({ allowed: true }),
      } as unknown as AiWsRateLimitService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  // 1
  it('normal availability: an entitled guest turn runs and emits no error', async () => {
    const client = guestSocket();
    await gateway.onMessage(client, { content: 'hello' });

    expect(orchestrator.handleStream).toHaveBeenCalledTimes(1);
    expect(errorsOf(client)).toEqual([]);
    expect(doneOf(client)).toHaveLength(1);
  });

  // 4 + 10 — the reported bug.
  it('a transient entitlement-lookup failure is retried and the turn still runs (never FORBIDDEN)', async () => {
    entitlements.resolve.mockRejectedValueOnce(
      new Error('timeout exceeded when trying to connect'),
    );
    const client = guestSocket();

    await gateway.onMessage(client, { content: 'hello' });

    expect(entitlements.resolve).toHaveBeenCalledTimes(2);
    expect(orchestrator.handleStream).toHaveBeenCalledTimes(1);
    expect(errorsOf(client)).toEqual([]);
  });

  it('a lookup that keeps failing is a retryable SERVICE_UNAVAILABLE — still fail-closed, never the "not for this clinic" code', async () => {
    entitlements.resolve.mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), {
        code: 'ECONNREFUSED',
      }),
    );
    const client = guestSocket();

    await gateway.onMessage(client, { content: 'hello' });

    expect(orchestrator.handleStream).not.toHaveBeenCalled();
    const errors = errorsOf(client);
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe(ErrorCode.SERVICE_UNAVAILABLE);
    expect(FORBIDDEN_COPY_CODES).not.toContain(errors[0].code);
    // The raw infrastructure error never reaches the patient.
    expect(JSON.stringify(errors)).not.toMatch(/ECONNREFUSED|10\.0\.0\.5/);
  });

  // 5
  it('an entitlement lookup that hangs is bounded by a timeout and reported as temporarily unavailable', async () => {
    jest.useFakeTimers();
    try {
      entitlements.resolve.mockImplementation(() => new Promise(() => {}));
      const client = guestSocket();

      const turn = gateway.onMessage(client, { content: 'hello' });
      await jest.advanceTimersByTimeAsync(30_000);
      await turn;

      expect(orchestrator.handleStream).not.toHaveBeenCalled();
      expect(errorsOf(client).map((e) => e.code)).toEqual([
        ErrorCode.SERVICE_UNAVAILABLE,
      ]);
      expect(availabilityLogs()).toContainEqual(
        expect.objectContaining({
          outcome: 'unavailable',
          reason: 'entitlement_check_failed',
          errorCategory: 'timeout',
        }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  // 10
  it('recovers on the next message once the dependency is back', async () => {
    entitlements.resolve.mockRejectedValueOnce(new Error('db down'));
    entitlements.resolve.mockRejectedValueOnce(new Error('db down'));
    const client = guestSocket();

    await gateway.onMessage(client, { content: 'first' });
    expect(errorsOf(client).map((e) => e.code)).toEqual([
      ErrorCode.SERVICE_UNAVAILABLE,
    ]);

    await gateway.onMessage(client, { content: 'second' });
    expect(orchestrator.handleStream).toHaveBeenCalledTimes(1);
    expect(doneOf(client)).toHaveLength(1);
    // No new error for the second turn.
    expect(errorsOf(client)).toHaveLength(1);
  });

  // 8
  it('a genuine access denial is still FORBIDDEN (billing rules unchanged) and is NOT retried', async () => {
    entitlements.resolve.mockResolvedValue(denied);
    const client = guestSocket();

    await gateway.onMessage(client, { content: 'hello' });

    expect(entitlements.resolve).toHaveBeenCalledTimes(1);
    expect(orchestrator.handleStream).not.toHaveBeenCalled();
    expect(errorsOf(client)).toEqual([
      {
        code: ErrorCode.FORBIDDEN,
        message: 'The AI assistant is not available for this clinic',
      },
    ]);
    // Denial reason is logged with a safe category; the subscription wording
    // stays server-side.
    expect(JSON.stringify(errorsOf(client))).not.toContain('subscription');
    expect(availabilityLogs()).toContainEqual(
      expect.objectContaining({
        outcome: 'denied',
        reason: 'not_entitled',
        tenantId: DISCOVERY,
        accessSource: AccessSource.DENIED,
      }),
    );
  });

  it('a clinic in bad standing is denied with its own reason category', async () => {
    entitlements.resolve.mockResolvedValue({
      ...denied,
      tenantBlock: { approvalStatus: 'SUSPENDED', isActive: false },
    });
    const client = guestSocket();

    await gateway.onMessage(client, { content: 'hello' });

    expect(errorsOf(client).map((e) => e.code)).toEqual([ErrorCode.FORBIDDEN]);
    expect(availabilityLogs()).toContainEqual(
      expect.objectContaining({ outcome: 'denied', reason: 'tenant_blocked' }),
    );
  });

  // 7
  it('a socket with no clinic context never reaches the entitlement check or the forbidden copy', async () => {
    const client = guestSocket({ tenantId: undefined });

    await gateway.onMessage(client, { content: 'hello' });

    expect(entitlements.resolve).not.toHaveBeenCalled();
    expect(orchestrator.handleStream).not.toHaveBeenCalled();
    const codes = errorsOf(client).map((e) => e.code);
    expect(codes).toHaveLength(1);
    expect(FORBIDDEN_COPY_CODES).not.toContain(codes[0]);
  });

  it('a handover request with no clinic context is a validation error, not the forbidden copy', async () => {
    const client = guestSocket({ tenantId: undefined });

    await gateway.onHandover(client, { aiConversationId: CONV });

    expect(entitlements.resolve).not.toHaveBeenCalled();
    expect(errorsOf(client).map((e) => e.code)).toEqual([
      ErrorCode.VALIDATION_ERROR,
    ]);
  });

  // 4 / 5 — failures INSIDE the turn (provider) are never mislabelled.
  it.each([
    ['provider 5xx', Object.assign(new Error('upstream 502'), { status: 502 })],
    [
      'provider timeout',
      Object.assign(new Error('Request timed out.'), {
        name: 'APIConnectionTimeoutError',
      }),
    ],
  ])(
    'a %s during the turn surfaces as a retryable error, never as "not available for this clinic"',
    async (_label, failure) => {
      orchestrator.handleStream.mockRejectedValueOnce(failure);
      const client = guestSocket();

      await gateway.onMessage(client, { content: 'hello' });

      const codes = errorsOf(client).map((e) => e.code);
      expect(codes).toEqual([ErrorCode.INTERNAL_ERROR]);
      expect(FORBIDDEN_COPY_CODES).not.toContain(codes[0]);

      // …and the next turn works: nothing was marked permanently unavailable.
      await gateway.onMessage(client, { content: 'again' });
      expect(doneOf(client)).toHaveLength(1);
    },
  );

  // 9
  it('concurrent first turns on one socket each pass the gate independently, even when one lookup blips', async () => {
    let calls = 0;
    entitlements.resolve.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new Error('Connection terminated unexpectedly');
      return allowed;
    });
    const client = guestSocket();

    await Promise.all([
      gateway.onMessage(client, { content: 'a' }),
      gateway.onMessage(client, { content: 'b' }),
      gateway.onMessage(client, { content: 'c' }),
    ]);

    expect(orchestrator.handleStream).toHaveBeenCalledTimes(3);
    expect(errorsOf(client)).toEqual([]);
  });

  // 6
  it('a reconnected socket (fresh handshake, same guest) is served normally after a failure on the old one', async () => {
    entitlements.resolve.mockRejectedValueOnce(new Error('db down'));
    entitlements.resolve.mockRejectedValueOnce(new Error('db down'));
    const before = guestSocket();
    await gateway.onMessage(before, { content: 'hello' });
    expect(errorsOf(before).map((e) => e.code)).toEqual([
      ErrorCode.SERVICE_UNAVAILABLE,
    ]);

    const after = guestSocket();
    await gateway.onMessage(after, {
      content: 'hello again',
      aiConversationId: CONV,
    });
    expect(errorsOf(after)).toEqual([]);
    expect(doneOf(after)).toHaveLength(1);
  });

  it('availability logs carry ids and categories only — never message content or the raw error text', async () => {
    entitlements.resolve.mockRejectedValue(
      new Error('password authentication failed for user "postgres"'),
    );
    const client = guestSocket();

    await gateway.onMessage(client, { content: 'my phone is 0500000000' });

    const serialized = JSON.stringify(availabilityLogs());
    expect(availabilityLogs().length).toBeGreaterThan(0);
    expect(serialized).not.toContain('0500000000');
    expect(serialized).not.toContain('password authentication');
    expect(availabilityLogs()).toContainEqual(
      expect.objectContaining({
        event: 'ai.availability.decision',
        socketEvent: AI_EVENT.MESSAGE,
        tenantId: DISCOVERY,
        principal: 'guest',
        outcome: 'unavailable',
        attempts: 2,
        errorType: 'Error',
      }),
    );
  });
});
