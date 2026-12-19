// Legacy 1-token reservation keeps the settlement arithmetic easy to read here;
// the estimate-based reservation has its own coverage.
process.env.AI_TOKEN_RESERVE = '1';
import { ConfigService } from '@nestjs/config';

import { AiExecutionService } from './ai-execution.service';
import { AiPromptBudgetService } from './prompt/ai-prompt-budget.service';
import { USAGE_METRIC } from '../entitlements/usage-metric';

/**
 * Who pays for an AI turn, and what is charged to whose plan.
 *
 * The public booking assistant (an anonymous visitor's turn) is paid by
 * ZiyaraTech. F-20 attributes its ledger rows to the clinic the visitor chose so
 * the platform can see it per clinic, but it must never count toward that
 * clinic's plan or appear on its screens. A WhatsApp or dashboard turn is the
 * clinic's own and is charged to the clinic's plan exactly once.
 *
 * Every provider response is mocked: no live provider call is made.
 */

const DISCOVERY_TENANT = 'guest-discovery-tenant';
const CLINIC = 'clinic-x';
const CONVERSATION_ID = 'aiconv-1';
const ANSWER = 'Clinic X opens at 9am.';

interface Options {
  guest: boolean;
  channel: 'WEBSITE' | 'WHATSAPP' | 'DASHBOARD';
  /** Stream rounds: each yields this usage (undefined = no usage chunk). */
  rounds?: Array<
    | {
        promptTokens: number;
        completionTokens: number;
        cachedPromptTokens?: number;
        providerAttempts?: number;
      }
    | undefined
  >;
  /** Make the turn fail after the provider rounds ran. */
  failAfterProvider?: boolean;
  model?: string;
}

function build(opts: Options) {
  const config = new ConfigService({});
  const conversationTenant = opts.guest ? DISCOVERY_TENANT : CLINIC;

  const aiConversations = {
    findOne: jest.fn().mockResolvedValue({
      id: CONVERSATION_ID,
      status: 'ACTIVE',
      channel: opts.channel,
      agent: undefined,
      conversation: undefined,
      // A guest who has chosen a clinic: F-20 attributes the turn to it.
      session: opts.guest ? { selectedClinicId: CLINIC } : undefined,
    }),
  };
  const messages = {
    create: jest.fn((row: Record<string, unknown>) => row),
    save: jest
      .fn()
      .mockImplementation(async (row: Record<string, unknown>) => ({
        ...row,
        id: 'msg-1',
        created_at: new Date('2026-12-13T00:00:00Z'),
      })),
    find: jest.fn().mockResolvedValue([]),
  };
  const rounds = opts.rounds ?? [{ promptTokens: 120, completionTokens: 30 }];
  const provider = {
    name: 'openai',
    complete: jest.fn(),
    stream: jest.fn().mockImplementation(async function* () {
      // Each call is one round; only the last returns a plain answer.
      const call = provider.stream.mock.calls.length - 1;
      const last = call === rounds.length - 1;
      yield { delta: last ? ANSWER : '' };
      yield {
        delta: '',
        done: true,
        model: opts.model ?? 'gpt-5.6-luna',
        usage: rounds[call],
        toolCalls: last
          ? []
          : [{ id: `call-${call}`, name: 'get_clinic_info', arguments: '{}' }],
      };
    }),
  };
  const managerQuery = jest.fn().mockResolvedValue([]);
  const manager = { query: managerQuery, getRepository: () => messages };
  let persistFailed = false;
  const dataSource = {
    // Knowledge-scope re-proof of the guest's chosen clinic.
    query: jest.fn().mockResolvedValue([{ id: CLINIC }]),
    transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => {
      // The assistant-row write after the provider answered fails once; the
      // admission (quota reservation) and the failure settlement still run.
      if (
        opts.failAfterProvider &&
        !persistFailed &&
        provider.stream.mock.calls.length > 0
      ) {
        persistFailed = true;
        throw new Error('persist failed');
      }
      return cb(manager);
    }),
  };
  const usage = {
    incrementIfWithinLimit: jest
      .fn()
      .mockResolvedValue({ applied: true, fundedBy: 'plan' }),
    increment: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
    settleCreditRemainder: jest.fn().mockResolvedValue(undefined),
  };
  const costRecord = jest
    .fn()
    .mockResolvedValue({ inserted: true, costMicrousd: 1n });
  const rag = { retrieve: jest.fn().mockResolvedValue([]) };
  const metricsRecord = jest.fn().mockResolvedValue(undefined);
  const requests = {
    claim: jest.fn().mockResolvedValue('CLAIMED'),
    markProviderStarted: jest.fn().mockResolvedValue(undefined),
    complete: jest.fn().mockResolvedValue(undefined),
    completedResponse: jest.fn().mockResolvedValue(null),
    fail: jest.fn().mockResolvedValue(undefined),
  };
  const principal = opts.guest
    ? { id: 'guest-1', guest: true, permissions: [] }
    : { id: 'staff-1', guest: false, permissions: [] };

  const service = new AiExecutionService(
    aiConversations as never,
    messages as never,
    rag as never,
    { resolve: () => provider } as never,
    dataSource as never,
    usage as never,
    {
      execute: jest.fn().mockResolvedValue({ success: true, data: {} }),
    } as never,
    { getUser: () => principal, getCorrelationId: () => null } as never,
    {} as never,
    { record: metricsRecord } as never,
    { emit: jest.fn() } as never,
    new AiPromptBudgetService(config),
    {
      quoteChat: () => ({
        status: 'PRICED',
        provider: 'openai',
        requestedModel: 'gpt-5.6-luna',
        executionMode: 'STANDARD',
        costMicrousd: 1n,
      }),
      record: costRecord,
    } as never,
    requests as never,
    { resolve: () => ({ model: 'gpt-5.6-luna' }) } as never,
    {
      resolve: jest.fn().mockResolvedValue({
        executionMode: 'STANDARD',
        residencyRequired: false,
        region: null,
      }),
    } as never,
    {
      assertBillableActionAllowed: jest.fn().mockResolvedValue(undefined),
    } as never,
    { assertAccess: jest.fn().mockResolvedValue(undefined) } as never,
    config,
    { getTyped: jest.fn().mockResolvedValue(0.2) } as never,
    { describeSelection: jest.fn().mockResolvedValue(null) } as never,
    { findActiveForTurn: jest.fn().mockResolvedValue([]) } as never,
  );

  const transport = opts.channel === 'WHATSAPP' ? 'WHATSAPP' : 'WEBSOCKET';
  const run = () =>
    service.streamMessage(
      conversationTenant,
      CONVERSATION_ID,
      { content: 'When do you open?', idempotencyKey: 'wamid.ABC' },
      () => undefined,
      undefined,
      transport,
    );

  /** Tokens the plan meter of `tenant` ended up charged: reservations + settlements - releases. */
  const meterCharged = (tenant: string) => {
    const reserved = usage.incrementIfWithinLimit.mock.calls
      .filter((c) => c[0] === tenant && c[1] === USAGE_METRIC.AI_TOKENS)
      .reduce((s, c) => s + Number(c[2]), 0);
    const added = usage.increment.mock.calls
      .filter((c) => c[0] === tenant && c[1] === USAGE_METRIC.AI_TOKENS)
      .reduce((s, c) => s + Number(c[2]), 0);
    const released = usage.release.mock.calls
      .filter((c) => c[0] === tenant && c[1] === USAGE_METRIC.AI_TOKENS)
      .reduce((s, c) => s + Number(c[2]), 0);
    return reserved + added - released;
  };
  /** Tokens on the ledger rows recorded for the turn (provider-reported or estimated). */
  const ledgerRows = () =>
    costRecord.mock.calls.map((c) => c[0] as Record<string, unknown>);
  const ledgerTokens = () =>
    ledgerRows().reduce(
      (s, r) => s + Number(r.inputTokens ?? 0) + Number(r.outputTokens ?? 0),
      0,
    );

  return {
    run,
    requests,
    provider,
    usage,
    costRecord,
    rag,
    managerQuery,
    dataSource,
    metricsRecord,
    meterCharged,
    ledgerRows,
    ledgerTokens,
  };
}

describe('AiExecutionService: who pays for an AI turn', () => {
  it('a public booking-assistant (guest) turn is PLATFORM-paid and never touches the clinic plan', async () => {
    const h = build({ guest: true, channel: 'WEBSITE' });
    await h.run();

    // Attributed to the chosen clinic for the platform's per-clinic view ...
    expect(h.ledgerRows().length).toBeGreaterThan(0);
    for (const row of h.ledgerRows()) {
      expect(row.tenantId).toBe(CLINIC);
      // ... but paid by the platform, so no clinic screen or plan includes it.
      expect(row.costOwner).toBe('PLATFORM');
    }
    // The retrieval embedding is platform-paid too, on the discovery tenant's meter.
    expect(h.rag.retrieve.mock.calls[0][5]).toEqual(
      expect.objectContaining({
        quotaTenantId: DISCOVERY_TENANT,
        costOwner: 'PLATFORM',
      }),
    );
    // The clinic's plan meter is never reserved, settled or released.
    expect(h.meterCharged(CLINIC)).toBe(0);
    for (const fn of [
      h.usage.incrementIfWithinLimit,
      h.usage.increment,
      h.usage.release,
    ]) {
      expect(fn.mock.calls.every((c) => c[0] !== CLINIC)).toBe(true);
    }
    // The platform's own meter carries the real usage.
    expect(h.meterCharged(DISCOVERY_TENANT)).toBe(150);
    // The monthly usage roll-up is keyed on the payer, not on the clinic.
    const rollup = h.managerQuery.mock.calls.find((c) =>
      String(c[0]).includes('ai_usage_logs'),
    );
    expect(rollup?.[1]?.[0]).toBe(DISCOVERY_TENANT);
  });

  it.each([
    ['WhatsApp', 'WHATSAPP'],
    ['dashboard', 'DASHBOARD'],
  ] as const)(
    'a %s turn is CLINIC-paid and charges the clinic plan exactly what the ledger records',
    async (_l, channel) => {
      const h = build({ guest: false, channel });
      await h.run();

      for (const row of h.ledgerRows()) {
        expect(row.tenantId).toBe(CLINIC);
        expect(row.costOwner).toBe('CLINIC');
      }
      expect(h.ledgerTokens()).toBe(150);
      expect(h.meterCharged(CLINIC)).toBe(150);
      expect(h.rag.retrieve.mock.calls[0][5]).toEqual(
        expect.objectContaining({ costOwner: 'CLINIC' }),
      );
    },
  );

  it('a multi-round (tool loop) WhatsApp turn records one ledger row per round and meters their sum once', async () => {
    const h = build({
      guest: false,
      channel: 'WHATSAPP',
      rounds: [
        { promptTokens: 200, completionTokens: 20 },
        { promptTokens: 260, completionTokens: 40 },
      ],
    });
    await h.run();

    const chatRows = h.ledgerRows().filter((r) => r.requestKind === 'CHAT');
    expect(chatRows.map((r) => r.idempotencyKey)).toEqual([
      'wamid.ABC:chat:0',
      'wamid.ABC:chat:1',
    ]);
    expect(h.ledgerTokens()).toBe(520);
    expect(h.meterCharged(CLINIC)).toBe(520);
  });

  it('a turn that fails after the provider billed rounds settles the meter to those rounds, not to zero', async () => {
    const h = build({
      guest: false,
      channel: 'WHATSAPP',
      rounds: [{ promptTokens: 300, completionTokens: 50 }],
      failAfterProvider: true,
    });
    await expect(h.run()).rejects.toBeDefined();

    const provider = h.ledgerRows().filter((r) => r.success === true);
    expect(
      provider.reduce(
        (s, r) => s + Number(r.inputTokens) + Number(r.outputTokens),
        0,
      ),
    ).toBe(350);
    // Meter == what the provider reported for this clinic. It used to be released to 0.
    expect(h.meterCharged(CLINIC)).toBe(350);
    // The failure marker row is the clinic's too, and carries no tokens.
    const failure = h
      .ledgerRows()
      .find((r) => r.errorCode === 'UNKNOWN_PROVIDER_OUTCOME');
    expect(failure).toEqual(expect.objectContaining({ costOwner: 'CLINIC' }));
    expect(failure?.inputTokens ?? 0).toBe(0);
  });

  it('a stream with no usage chunk is metered on the estimate AND recorded on the ledger as estimated', async () => {
    const h = build({ guest: false, channel: 'WHATSAPP', rounds: [undefined] });
    await h.run();

    const estimated = h.ledgerRows().filter((r) => r.usageEstimated === true);
    expect(estimated).toHaveLength(1);
    expect(estimated[0]).toEqual(
      expect.objectContaining({
        idempotencyKey: 'wamid.ABC:chat:estimated',
        toolLoopIndex: 0,
        costOwner: 'CLINIC',
        errorCode: 'USAGE_ESTIMATED',
        quote: expect.objectContaining({
          status: 'UNPRICED',
          costMicrousd: null,
        }),
      }),
    );
    // The meter and the ledger agree on the estimated figure.
    expect(h.ledgerTokens()).toBeGreaterThan(0);
    expect(h.meterCharged(CLINIC)).toBe(h.ledgerTokens());
  });

  it('telemetry carries the same owner as the ledger: PLATFORM for a guest turn, CLINIC for WhatsApp', async () => {
    const guest = build({ guest: true, channel: 'WEBSITE' });
    await guest.run();
    expect(guest.metricsRecord.mock.calls[0][0]).toEqual(
      expect.objectContaining({ tenantId: CLINIC, costOwner: 'PLATFORM' }),
    );

    const wa = build({ guest: false, channel: 'WHATSAPP' });
    await wa.run();
    expect(wa.metricsRecord.mock.calls[0][0]).toEqual(
      expect.objectContaining({ tenantId: CLINIC, costOwner: 'CLINIC' }),
    );
  });

  it('a failed turn records a PLATFORM failure metric for a guest, never a clinic one', async () => {
    const h = build({
      guest: true,
      channel: 'WEBSITE',
      rounds: [{ promptTokens: 100, completionTokens: 10 }],
      failAfterProvider: true,
    });
    await expect(h.run()).rejects.toBeDefined();
    const failure = h.metricsRecord.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .find((m) => m.success === false);
    expect(failure).toEqual(expect.objectContaining({ costOwner: 'PLATFORM' }));
  });

  it('the admission is recorded as a durable reservation in the same transaction as the meter increment', async () => {
    const h = build({ guest: false, channel: 'WHATSAPP' });
    await h.run();
    const [first] = h.usage.incrementIfWithinLimit.mock.calls;
    // incrementIfWithinLimit ran with the transaction's manager ...
    expect(first[3]).toEqual(
      expect.objectContaining({ query: h.managerQuery }),
    );
    // ... and the reservation row was written on that same manager, keyed on the request.
    const insert = h.managerQuery.mock.calls.find((c) =>
      String(c[0]).includes('INSERT INTO ai_quota_reservations'),
    );
    expect(insert?.[1]).toEqual([
      expect.any(String),
      CLINIC,
      CLINIC,
      'wamid.ABC',
      'CHAT',
      expect.stringMatching(/^\d{4}-\d{2}$/),
      'plan',
      // the units the meter was incremented by (AI_TOKEN_RESERVE)
      first[2],
    ]);
  });

  it('a guest turn points its reservation at the chosen clinic, where its ledger rows are written', async () => {
    const h = build({ guest: true, channel: 'WEBSITE' });
    await h.run();
    const update = (
      h.dataSource.query.mock.calls as unknown as Array<[string, unknown[]]>
    ).find((c) => c[0].includes('SET ledger_tenant_id'));
    expect(update?.[1]).toEqual([expect.any(String), CLINIC]);
  });

  /*
   * 2026-12-18 audit: the recorded figure must be exactly what the provider
   * reported, never more. These pin the three ways a ledger could overstate a
   * clinic's usage: counting cached prompt tokens twice, turning a provider retry
   * into extra tokens, and recording a replayed request again.
   */
  it('records exactly the provider-reported usage: cached prompt tokens are a subset, never added again', async () => {
    const h = build({
      guest: false,
      channel: 'WHATSAPP',
      rounds: [
        { promptTokens: 9000, completionTokens: 40, cachedPromptTokens: 8000 },
        { promptTokens: 9300, completionTokens: 120, cachedPromptTokens: 9000 },
      ],
    });
    await h.run();

    const chat = h.ledgerRows().filter((r) => r.requestKind === 'CHAT' && r.success);
    expect(chat.map((r) => [r.inputTokens, r.cachedInputTokens, r.outputTokens])).toEqual([
      [9000, 8000, 40],
      [9300, 9000, 120],
    ]);
    // prompt + completion as reported (18,460), not prompt + cached + completion.
    expect(h.ledgerTokens()).toBe(18_460);
    expect(h.meterCharged(CLINIC)).toBe(18_460);
  });

  it('a provider retry adds an unpriced zero-token marker, never extra tokens', async () => {
    const h = build({
      guest: false,
      channel: 'WHATSAPP',
      rounds: [{ promptTokens: 500, completionTokens: 50, providerAttempts: 2 }],
    });
    await h.run();

    const marker = h
      .ledgerRows()
      .find((r) => r.errorCode === 'RETRY_USAGE_UNKNOWN');
    expect(marker).toMatchObject({ success: false });
    expect(Number(marker?.inputTokens ?? 0) + Number(marker?.outputTokens ?? 0)).toBe(0);
    expect(h.ledgerTokens()).toBe(550);
  });

  it('a replay of a request that already completed records nothing and charges nothing', async () => {
    const h = build({ guest: false, channel: 'WHATSAPP' });
    h.requests.claim.mockResolvedValue('COMPLETED');
    h.requests.completedResponse.mockResolvedValue({
      message: { ai_conversation_id: CONVERSATION_ID, content: ANSWER },
      usage: { promptTokens: 120, completionTokens: 30, totalTokens: 150 },
    });
    await h.run();

    expect(h.provider.stream).not.toHaveBeenCalled();
    expect(h.ledgerRows()).toEqual([]);
    expect(h.meterCharged(CLINIC)).toBe(0);
  });

  it('a request that is still running is refused as AI_TURN_IN_PROGRESS, without a provider call or a charge', async () => {
    const h = build({ guest: true, channel: 'WEBSITE' });
    h.requests.claim.mockResolvedValue('IN_FLIGHT');
    await expect(h.run()).rejects.toMatchObject({ code: 'AI_TURN_IN_PROGRESS' });
    expect(h.provider.stream).not.toHaveBeenCalled();
    expect(h.ledgerRows()).toEqual([]);
    expect(h.meterCharged(CLINIC)).toBe(0);
    expect(h.meterCharged(DISCOVERY_TENANT)).toBe(0);
  });
});
