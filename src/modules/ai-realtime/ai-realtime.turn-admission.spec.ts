import { Socket } from 'socket.io';

import {
  AI_INTERACTIVE_TURN_DEADLINE_MS_DEFAULT,
  AiRealtimeGateway,
  socketRequestKey,
} from './ai-realtime.gateway';
import { AiOrchestratorService } from '../ai-orchestrator/ai-orchestrator.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { HandoverRequestService } from '../ai/handover-request.service';
import { AiConversationAccessService } from '../ai/ai-conversation-access.service';
import { HandoverChatService } from './handover-chat.service';
import { AgentPresenceService } from './agent-presence.service';
import { WsAuthService } from './ws-auth.service';
import { AI_EVENT } from './ai-events.constants';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { FeatureKey } from '../entitlements/feature-registry';
import {
  AccessSource,
  QuotaPolicy,
} from '../entitlements/tenant-access-decision';
import { AiWsRateLimitService } from './ai-ws-rate-limit.service';
import { AiTurnLock, AiTurnLockService } from './ai-turn-lock.service';
import { ErrorCode } from '../../common/errors/error-code';
import { AppError } from '../../common/errors/app-error';

/**
 * How a socket turn is admitted (2026-12-18 booking chatbot stability audit):
 *  - an event that arrives before the handshake finished authenticating waits
 *    for it instead of being refused as "unauthenticated";
 *  - one turn at a time per conversation (a second one is told to wait);
 *  - the client's idempotency key is scoped to the sender;
 *  - website turns get a server-set deadline for starting tool rounds;
 *  - a first message learns its new conversation id before the model runs.
 */
describe('AiRealtimeGateway — turn admission', () => {
  const TENANT_ID = 't1';
  const CONV = '00000000-0000-4000-8000-00000000c0a1';
  const VALID = '11111111-1111-4111-8111-111111111111';

  function build(
    opts: {
      handleStream?: jest.Mock;
      locks?: Partial<AiTurnLockService>;
      wsAuth?: Partial<WsAuthService>;
    } = {},
  ) {
    const handleStream =
      opts.handleStream ??
      jest.fn(async (_t, _input, _onToken, _onTool, onConversation) => {
        onConversation?.(CONV);
        return {
          aiConversationId: CONV,
          reply: { content: 'ok' },
          usage: {},
          streamed: true,
        };
      });
    const gateway = new AiRealtimeGateway(
      (opts.wsAuth ?? {}) as unknown as WsAuthService,
      { handleStream } as unknown as AiOrchestratorService,
      new TenantContextService(),
      {
        create: jest.fn(),
        requestForCustomer: jest.fn(),
        canAgentAccess: jest.fn().mockResolvedValue(false),
      } as unknown as HandoverRequestService,
      { sendAgentReply: jest.fn() } as unknown as HandoverChatService,
      {} as unknown as AgentPresenceService,
      {
        canAccess: jest.fn().mockResolvedValue(true),
      } as unknown as AiConversationAccessService,
      {
        resolve: jest.fn().mockResolvedValue({
          allowed: true,
          tenantId: TENANT_ID,
          featureKey: FeatureKey.AI_ASSISTANT,
          source: AccessSource.FEATURE_OVERRIDE,
          quotaPolicy: QuotaPolicy.UNMETERED_BY_PLAN,
        }),
        shouldBlock: jest.fn().mockReturnValue(false),
      } as unknown as AccessControlService,
      {
        checkAndRecord: jest.fn().mockResolvedValue({ allowed: true }),
      } as unknown as AiWsRateLimitService,
      undefined,
      undefined,
      opts.locks as AiTurnLockService | undefined,
    );
    (gateway as unknown as { server: unknown }).server = {
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    };
    return { gateway, handleStream };
  }

  const guestUser = {
    id: 'guest-1',
    tenantId: TENANT_ID,
    email: null,
    roles: [],
    permissions: [],
    guest: true,
  };

  const socket = (data: Record<string, unknown> = {}): Socket =>
    ({
      id: 'sock-1',
      connected: true,
      handshake: { headers: {}, address: '10.0.0.1' },
      data: {
        tenantId: TENANT_ID,
        userId: 'guest-1',
        user: guestUser,
        ...data,
      },
      emit: jest.fn(),
      join: jest.fn(),
      disconnect: jest.fn(),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
      rooms: new Set<string>(),
    }) as unknown as Socket;

  const emitted = (s: Socket, event: string) =>
    (s.emit as jest.Mock).mock.calls
      .filter((c) => c[0] === event)
      .map((c) => c[1]);

  describe('socketRequestKey', () => {
    it('scopes a client key to its sender, at a fixed length', () => {
      const a = socketRequestKey(TENANT_ID, 'guest-1', 'turn-key-0001');
      expect(a).toMatch(/^ws:[0-9a-f]{40}$/);
      expect(socketRequestKey(TENANT_ID, 'guest-1', 'turn-key-0001')).toBe(a);
      expect(socketRequestKey(TENANT_ID, 'guest-2', 'turn-key-0001')).not.toBe(
        a,
      );
      expect(socketRequestKey('t2', 'guest-1', 'turn-key-0001')).not.toBe(a);
      expect(socketRequestKey(TENANT_ID, 'guest-1', undefined)).toBeUndefined();
    });

    it('stays inside the ledger key column with its longest suffix', () => {
      const key = socketRequestKey(TENANT_ID, 'guest-1', 'x'.repeat(120))!;
      expect(`${key}:chat:4:retry-uncertainty`.length).toBeLessThanOrEqual(180);
    });
  });

  describe('handshake race', () => {
    it('a message that arrives before the handshake finished waits for it instead of being refused', async () => {
      let finishAuth!: (v: { user: typeof guestUser; expiresAt: null }) => void;
      const { gateway, handleStream } = build({
        wsAuth: {
          authenticateHandshake: jest.fn(
            () => new Promise((resolve) => (finishAuth = resolve)),
          ) as never,
        },
      });
      // A brand-new socket: nothing on it yet, exactly as Nest hands it over.
      const s = socket({
        tenantId: undefined,
        userId: undefined,
        user: undefined,
      });
      const connecting = gateway.handleConnection(s);
      const message = gateway.onMessage(s, { content: 'hello' });

      // The frame is held, not answered with "unauthenticated socket".
      await Promise.resolve();
      expect(emitted(s, AI_EVENT.ERROR)).toEqual([]);

      finishAuth({ user: guestUser, expiresAt: null });
      await connecting;
      await message;
      expect(emitted(s, AI_EVENT.ERROR)).toEqual([]);
      expect(handleStream).toHaveBeenCalledTimes(1);
    });

    it('a socket whose handshake failed is still refused', async () => {
      const { gateway, handleStream } = build({
        wsAuth: {
          authenticateHandshake: jest
            .fn()
            .mockRejectedValue(new Error('bad token')) as never,
        },
      });
      const s = socket({
        tenantId: undefined,
        userId: undefined,
        user: undefined,
      });
      const connecting = gateway.handleConnection(s);
      const message = gateway.onMessage(s, { content: 'hello' });
      await connecting;
      await message;
      expect(handleStream).not.toHaveBeenCalled();
      expect(s.disconnect).toHaveBeenCalledWith(true);
    });
  });

  describe('one turn at a time per conversation', () => {
    it('refuses a second turn on a conversation that is still answering, without running it', async () => {
      const locks = {
        acquire: jest.fn().mockResolvedValue(null),
        release: jest.fn(),
      };
      const { gateway, handleStream } = build({ locks });
      const s = socket();
      await gateway.onMessage(s, { content: 'again', aiConversationId: VALID });

      expect(handleStream).not.toHaveBeenCalled();
      expect(emitted(s, AI_EVENT.ERROR)).toEqual([
        expect.objectContaining({ code: ErrorCode.AI_TURN_IN_PROGRESS }),
      ]);
      expect(emitted(s, AI_EVENT.THINKING)).toEqual([]);
      expect(locks.acquire).toHaveBeenCalledWith(
        `${TENANT_ID}:conversation:${VALID}`,
      );
    });

    it('serializes a first message per sender, and always releases the lock', async () => {
      const lock: AiTurnLock = { key: 'k', token: 'tok' };
      const locks = {
        acquire: jest.fn().mockResolvedValue(lock),
        release: jest.fn().mockResolvedValue(undefined),
      };
      const failing = jest.fn().mockRejectedValue(new Error('provider down'));
      const { gateway } = build({ locks, handleStream: failing });
      const s = socket();
      await gateway.onMessage(s, { content: 'hello' });

      expect(locks.acquire).toHaveBeenCalledWith(`${TENANT_ID}:new:guest-1`);
      expect(locks.release).toHaveBeenCalledWith(lock);
    });
  });

  describe('the turn the orchestrator is asked to run', () => {
    it('carries a server-set deadline and the scoped key, never the raw client key', async () => {
      const { gateway, handleStream } = build();
      const before = Date.now();
      await gateway.onMessage(socket(), {
        content: 'hello',
        idempotencyKey: 'client-key-0001',
      });
      const input = handleStream.mock.calls[0][1];
      expect(input.idempotencyKey).toBe(
        socketRequestKey(TENANT_ID, 'guest-1', 'client-key-0001'),
      );
      expect(input.origin.deadlineAt).toBeGreaterThanOrEqual(
        before + AI_INTERACTIVE_TURN_DEADLINE_MS_DEFAULT,
      );
      expect(input.origin.deadlineAt).toBeLessThan(
        Date.now() + AI_INTERACTIVE_TURN_DEADLINE_MS_DEFAULT + 1000,
      );
      expect(input.origin).not.toHaveProperty('waMessageId');
    });

    it('tells a FIRST message its new conversation id before the answer, and joins its room', async () => {
      const { gateway } = build();
      const s = socket();
      await gateway.onMessage(s, { content: 'I want a dentist' });

      expect(emitted(s, AI_EVENT.THINKING)).toEqual([
        { aiConversationId: null },
        { aiConversationId: CONV },
      ]);
      expect(s.join).toHaveBeenCalledWith(expect.stringContaining(CONV));
    });

    it('does not repeat ai:thinking when the conversation was already known', async () => {
      const { gateway } = build();
      const s = socket();
      await gateway.onMessage(s, { content: 'next', aiConversationId: CONV });
      expect(emitted(s, AI_EVENT.THINKING)).toEqual([
        { aiConversationId: CONV },
      ]);
    });

    it('passes AI_TURN_IN_PROGRESS through when the same request is still running', async () => {
      const inFlight = jest
        .fn()
        .mockRejectedValue(new AppError(ErrorCode.AI_TURN_IN_PROGRESS));
      const { gateway } = build({ handleStream: inFlight });
      const s = socket();
      await gateway.onMessage(s, {
        content: 'hello',
        aiConversationId: CONV,
        idempotencyKey: 'client-key-0001',
      });
      expect(emitted(s, AI_EVENT.ERROR)).toEqual([
        expect.objectContaining({ code: ErrorCode.AI_TURN_IN_PROGRESS }),
      ]);
    });
  });
});
