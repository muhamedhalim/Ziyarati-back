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
import { AI_MESSAGE_MAX_CHARS } from '../ai/ai.constants';

/**
 * The patient-facing ZiyaraBooking assistant at the socket: it is gated on the
 * Guest Discovery tenant's own decision ONLY (never on the clinic the visitor is
 * booking with), and every abuse/security guardrail in front of a turn still
 * refuses what it refused before — this change removed billing gates, not
 * protections.
 */
describe('AiRealtimeGateway — patient-facing assistant availability and guardrails', () => {
  const DISCOVERY = '00000000-0000-4000-8000-00000000d15c';
  const CONV = '00000000-0000-4000-8000-00000000c0a1';

  let gateway: AiRealtimeGateway;
  let orchestrator: { handleStream: jest.Mock };
  let entitlements: { resolve: jest.Mock; shouldBlock: jest.Mock };
  let rateLimit: { checkAndRecord: jest.Mock };

  const guestSocket = (data: Record<string, unknown> = {}): Socket =>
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
        ...data,
      },
      handshake: { headers: {}, address: '203.0.113.9' },
      emit: jest.fn(),
      join: jest.fn(),
      leave: jest.fn(),
      disconnect: jest.fn(),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
      rooms: new Set<string>(),
    }) as unknown as Socket;

  const errorsOf = (client: Socket) =>
    (client.emit as jest.Mock).mock.calls
      .filter(([event]) => event === AI_EVENT.ERROR)
      .map(([, payload]) => payload as { code: string; message: string });

  beforeEach(() => {
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    orchestrator = {
      handleStream: jest.fn().mockResolvedValue({
        aiConversationId: CONV,
        reply: { content: 'hi' },
        usage: {},
        streamed: false,
      }),
    };
    // What the authority now returns for the Guest Discovery system tenant,
    // whatever any clinic's billing looks like.
    entitlements = {
      resolve: jest.fn().mockResolvedValue({
        allowed: true,
        tenantId: DISCOVERY,
        featureKey: FeatureKey.AI_ASSISTANT,
        source: AccessSource.PLATFORM_FREE_MODE,
        quotaPolicy: QuotaPolicy.UNMETERED_PLATFORM_FREE,
      }),
      shouldBlock: jest.fn().mockReturnValue(true),
    };
    rateLimit = {
      checkAndRecord: jest.fn().mockResolvedValue({ allowed: true }),
    };
    gateway = new AiRealtimeGateway(
      {} as unknown as WsAuthService,
      orchestrator as unknown as AiOrchestratorService,
      new TenantContextService(),
      {
        requestForCustomer: jest.fn(),
        canAgentAccess: jest.fn().mockResolvedValue(false),
      } as unknown as HandoverRequestService,
      {} as unknown as HandoverChatService,
      {} as unknown as AgentPresenceService,
      {
        canAccess: jest.fn().mockResolvedValue(true),
      } as unknown as AiConversationAccessService,
      entitlements as unknown as AccessControlService,
      rateLimit as unknown as AiWsRateLimitService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('serves a guest booking turn, asking only about the discovery tenant — never the clinic being booked', async () => {
    const client = guestSocket();
    await gateway.onMessage(client, {
      content: 'أريد حجز موعد مع دكتور أسنان',
      aiConversationId: CONV,
    });

    expect(errorsOf(client)).toEqual([]);
    expect(orchestrator.handleStream).toHaveBeenCalledTimes(1);
    expect(entitlements.resolve).toHaveBeenCalledTimes(1);
    expect(entitlements.resolve).toHaveBeenCalledWith(
      DISCOVERY,
      FeatureKey.AI_ASSISTANT,
    );
    // The turn keeps the conversation it was asked about (clinic, doctor and
    // service selections live on that conversation's server-side session).
    expect(orchestrator.handleStream.mock.calls[0][0]).toBe(DISCOVERY);
    expect(orchestrator.handleStream.mock.calls[0][1]).toMatchObject({
      aiConversationId: CONV,
    });
  });

  it('a genuine administrative suspension still refuses with FORBIDDEN (kill switch kept)', async () => {
    entitlements.resolve.mockResolvedValue({
      allowed: false,
      tenantId: DISCOVERY,
      featureKey: FeatureKey.AI_ASSISTANT,
      source: AccessSource.DENIED,
      quotaPolicy: QuotaPolicy.BLOCKED,
      reason: 'Feature is administratively suspended for this tenant',
    });
    const client = guestSocket();
    await gateway.onMessage(client, { content: 'hello' });
    expect(orchestrator.handleStream).not.toHaveBeenCalled();
    expect(errorsOf(client).map((e) => e.code)).toEqual([ErrorCode.FORBIDDEN]);
  });

  describe('abuse protections still apply to anonymous visitors', () => {
    it('per-guest rate limit refuses with RATE_LIMITED', async () => {
      rateLimit.checkAndRecord.mockResolvedValueOnce({
        allowed: false,
        code: ErrorCode.RATE_LIMITED,
        tier: 'guest',
      });
      const client = guestSocket();
      await gateway.onMessage(client, { content: 'hello' });
      expect(orchestrator.handleStream).not.toHaveBeenCalled();
      expect(errorsOf(client).map((e) => e.code)).toEqual([
        ErrorCode.RATE_LIMITED,
      ]);
    });

    it('the per-source and platform-wide daily ceilings are both checked for a guest', async () => {
      const client = guestSocket();
      await gateway.onMessage(client, { content: 'hello' });
      const tiers = rateLimit.checkAndRecord.mock.calls.map((c) => c[1]);
      expect(tiers).toEqual(['guest', 'guest-source', 'guest-day']);
    });

    it('the platform daily ceiling refuses with RATE_LIMITED', async () => {
      rateLimit.checkAndRecord
        .mockResolvedValueOnce({ allowed: true })
        .mockResolvedValueOnce({ allowed: true })
        .mockResolvedValueOnce({
          allowed: false,
          code: ErrorCode.RATE_LIMITED,
          tier: 'guest-day',
        });
      const client = guestSocket();
      await gateway.onMessage(client, { content: 'hello' });
      expect(orchestrator.handleStream).not.toHaveBeenCalled();
      expect(errorsOf(client)[0].code).toBe(ErrorCode.RATE_LIMITED);
    });

    it('an oversize message is refused before any entitlement or rate-limit work', async () => {
      const client = guestSocket();
      await gateway.onMessage(client, {
        content: 'x'.repeat(AI_MESSAGE_MAX_CHARS + 1),
      });
      expect(errorsOf(client).map((e) => e.code)).toEqual([
        ErrorCode.VALIDATION_ERROR,
      ]);
      expect(entitlements.resolve).not.toHaveBeenCalled();
      expect(rateLimit.checkAndRecord).not.toHaveBeenCalled();
    });

    it('a malformed conversation id never reaches the database', async () => {
      const client = guestSocket();
      await gateway.onMessage(client, {
        content: 'hello',
        aiConversationId: "1' OR '1'='1",
      });
      expect(errorsOf(client).map((e) => e.code)).toEqual([
        ErrorCode.VALIDATION_ERROR,
      ]);
      expect(orchestrator.handleStream).not.toHaveBeenCalled();
    });
  });

  describe('authentication and authorization are unchanged', () => {
    it('a socket with no tenant is refused and never runs a turn', async () => {
      const client = guestSocket({ tenantId: undefined });
      await gateway.onMessage(client, { content: 'hello' });
      expect(orchestrator.handleStream).not.toHaveBeenCalled();
      expect(entitlements.resolve).not.toHaveBeenCalled();
    });

    it('a STAFF socket still needs ai.conversations.manage (staff AI is not opened up)', async () => {
      const client = guestSocket({
        tenantId: 'clinic-1',
        user: {
          id: 'u1',
          tenantId: 'clinic-1',
          roles: ['doctor'],
          permissions: [],
          guest: false,
        },
      });
      await gateway.onMessage(client, { content: 'hello' });
      expect(orchestrator.handleStream).not.toHaveBeenCalled();
      expect(errorsOf(client).map((e) => e.code)).toEqual([
        ErrorCode.FORBIDDEN,
      ]);
    });

    it("a STAFF socket is still gated on its own clinic's AI entitlement", async () => {
      entitlements.resolve.mockResolvedValue({
        allowed: false,
        tenantId: 'clinic-1',
        featureKey: FeatureKey.AI_ASSISTANT,
        source: AccessSource.DENIED,
        quotaPolicy: QuotaPolicy.BLOCKED,
        notInPlan: true,
      });
      const client = guestSocket({
        tenantId: 'clinic-1',
        user: {
          id: 'u1',
          tenantId: 'clinic-1',
          roles: ['admin'],
          permissions: ['ai.conversations.manage'],
          guest: false,
        },
      });
      await gateway.onMessage(client, { content: 'hello' });
      expect(entitlements.resolve).toHaveBeenCalledWith(
        'clinic-1',
        FeatureKey.AI_ASSISTANT,
      );
      expect(orchestrator.handleStream).not.toHaveBeenCalled();
      expect(errorsOf(client).map((e) => e.code)).toEqual([
        ErrorCode.FORBIDDEN,
      ]);
    });
  });
});
