/**
 * Production 2026-12-12 — ZiyaraBooking "works, then just stops answering".
 *
 * `ai:done` was emitted only to the socket the message arrived on. When that
 * socket dropped mid-turn (a rolling deploy or AZ rebalance draining its task —
 * 11 rollouts in 3 days — or a network switch), the client reconnected with a
 * NEW socket, possibly on the other task: the answer was saved, never shown, and
 * nothing logged an error. These pin the two recoveries:
 *  - a finished turn whose socket is gone is redelivered to the SAME principal's
 *    own room (any instance, via the Redis adapter) — never the conversation
 *    room, which can hold another clinic's agent;
 *  - a client re-joining gets the saved answer back in the `ai:join` ack.
 */
import type { Socket } from 'socket.io';

import { AiRealtimeGateway } from './ai-realtime.gateway';
import { AI_EVENT } from './ai-events.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import type { WsAuthService } from './ws-auth.service';
import type { AiOrchestratorService } from '../ai-orchestrator/ai-orchestrator.service';
import type { HandoverRequestService } from '../ai/handover-request.service';
import type { HandoverChatService } from './handover-chat.service';
import type { AgentPresenceService } from './agent-presence.service';
import type { AiConversationAccessService } from '../ai/ai-conversation-access.service';
import type { AccessControlService } from '../subscription-billing/access-control.service';
import type { AiWsRateLimitService } from './ai-ws-rate-limit.service';
import type { AiMessageService } from '../ai/ai-message.service';
import { FeatureKey } from '../subscription-billing/feature-registry';
import {
  AccessSource,
  QuotaPolicy,
} from '../subscription-billing/tenant-access-decision';

const T = 'discovery-tenant';
const CONV = '00000000-0000-4000-8000-00000000c0a1';
const REPLY = 'مرحباً! Dr. Sara is available on Tuesday at 9:00.';

function build(opts: {
  onTurn?: (client: Socket) => void;
  latest?: jest.Mock;
}) {
  let current: Socket | undefined;
  const orchestrator = {
    handleStream: jest.fn(async () => {
      opts.onTurn?.(current!);
      return {
        aiConversationId: CONV,
        reply: { content: REPLY },
        usage: {},
        streamed: true,
      };
    }),
  };
  const roomEmit = jest.fn();
  const gateway = new AiRealtimeGateway(
    {} as unknown as WsAuthService,
    orchestrator as unknown as AiOrchestratorService,
    new TenantContextService(),
    {
      canAgentAccess: jest.fn().mockResolvedValue(false),
    } as unknown as HandoverRequestService,
    {} as unknown as HandoverChatService,
    {} as unknown as AgentPresenceService,
    {
      canAccess: jest.fn().mockResolvedValue(true),
    } as unknown as AiConversationAccessService,
    {
      resolve: jest.fn().mockResolvedValue({
        allowed: true,
        tenantId: T,
        featureKey: FeatureKey.AI_ASSISTANT,
        source: AccessSource.PLATFORM_FREE_MODE,
        quotaPolicy: QuotaPolicy.UNMETERED_PLATFORM_FREE,
      }),
      shouldBlock: jest.fn().mockReturnValue(true),
    } as unknown as AccessControlService,
    {
      checkAndRecord: jest.fn().mockResolvedValue({ allowed: true }),
    } as unknown as AiWsRateLimitService,
    undefined,
    (opts.latest
      ? { latestAssistantReply: opts.latest }
      : undefined) as unknown as AiMessageService,
  );
  const serverTo = jest.fn().mockReturnValue({ emit: roomEmit });
  (gateway as unknown as { server: unknown }).server = { to: serverTo };
  const guest = (): Socket => {
    const s = {
      id: 'sock-1',
      connected: true,
      data: {
        tenantId: T,
        userId: 'guest-1',
        user: {
          id: 'guest-1',
          tenantId: T,
          roles: [],
          permissions: [],
          guest: true,
        },
      },
      emit: jest.fn(),
      join: jest.fn(),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
      rooms: new Set<string>(),
    } as unknown as Socket;
    current = s;
    return s;
  };
  return { gateway, guest, serverTo, roomEmit };
}

const doneOn = (client: Socket) =>
  (client.emit as jest.Mock).mock.calls.filter((c) => c[0] === AI_EVENT.DONE);

describe('AiRealtimeGateway — a finished answer reaches the visitor even if their socket dropped mid-turn', () => {
  it('a connected socket gets ai:done directly, exactly as before (no redelivery)', async () => {
    const { gateway, guest, serverTo } = build({});
    const client = guest();

    await gateway.onMessage(client, { content: 'hello' });

    expect(doneOn(client)).toHaveLength(1);
    expect(doneOn(client)[0][1].reply.content).toBe(REPLY);
    expect(serverTo).not.toHaveBeenCalled();
  });

  it("a socket that dropped mid-turn: the answer goes to the same guest's own room, marked redelivered", async () => {
    const { gateway, guest, serverTo, roomEmit } = build({
      onTurn: (c) => {
        (c as unknown as { connected: boolean }).connected = false;
      },
    });
    const client = guest();

    await gateway.onMessage(client, { content: 'hello' });

    expect(doneOn(client)).toHaveLength(0);
    expect(serverTo).toHaveBeenCalledWith(`principal:${T}:guest-1`);
    expect(roomEmit).toHaveBeenCalledWith(
      AI_EVENT.DONE,
      expect.objectContaining({
        aiConversationId: CONV,
        reply: { content: REPLY },
        redelivered: true,
      }),
    );
    // Never the conversation room: it can hold another clinic's agent.
    expect(serverTo).not.toHaveBeenCalledWith(`conv:${CONV}`);
  });
});

describe('AiRealtimeGateway — ai:join hands a reconnecting client the answer it missed', () => {
  it('returns the saved reply in the ack', async () => {
    const latest = jest
      .fn()
      .mockResolvedValue({ content: REPLY, at: '2026-12-12T09:00:00.000Z' });
    const { gateway, guest } = build({ latest });
    const client = guest();

    await expect(
      gateway.onJoin(client, { aiConversationId: CONV }),
    ).resolves.toEqual({
      joined: CONV,
      lastReply: { content: REPLY, at: '2026-12-12T09:00:00.000Z' },
    });
    // Read in the socket's OWN tenant, for the conversation it just proved access to.
    expect(latest).toHaveBeenCalledWith(T, CONV);
  });

  it('omits lastReply when the newest message is not an AI answer (turn still running)', async () => {
    const { gateway, guest } = build({
      latest: jest.fn().mockResolvedValue(null),
    });
    await expect(
      gateway.onJoin(guest(), { aiConversationId: CONV }),
    ).resolves.toEqual({ joined: CONV });
  });

  it('a failed read never fails the join', async () => {
    const { gateway, guest } = build({
      latest: jest.fn().mockRejectedValue(new Error('db down')),
    });
    await expect(
      gateway.onJoin(guest(), { aiConversationId: CONV }),
    ).resolves.toEqual({ joined: CONV });
  });

  it('a conversation the socket cannot access returns nothing and reads nothing', async () => {
    const latest = jest.fn();
    const { gateway, guest } = build({ latest });
    const client = guest();
    await expect(
      gateway.onJoin(client, { aiConversationId: 'not-a-uuid' }),
    ).resolves.toEqual({ joined: null });
    expect(latest).not.toHaveBeenCalled();
  });
});
