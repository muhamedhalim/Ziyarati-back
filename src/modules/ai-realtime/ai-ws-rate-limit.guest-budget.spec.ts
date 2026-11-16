import { AiWsRateLimitService } from './ai-ws-rate-limit.service';

/**
 * GAP-08 — the platform-wide anonymous AI budget is one shared counter, so its
 * exhaustion must be announced (CloudWatch alarm `ai-guest-budget`) exactly once
 * per level per day, never per refused turn.
 */
describe('AiWsRateLimitService — guest daily budget alerts (GAP-08)', () => {
  const LIMIT = 10;

  function build() {
    let counter = 0;
    const rateLimiter = {
      defineCommand: jest.fn(),
      aiWsTurnRecord: jest.fn(async () => ++counter),
    };
    const config = {
      get: jest.fn((key: string, fallback?: unknown) =>
        key === 'AI_GUEST_DAILY_TURN_BUDGET' ? LIMIT : fallback,
      ),
    };
    const service = new AiWsRateLimitService(
      { rateLimiter } as never,
      config as never,
    );
    const warn = jest.fn();
    const error = jest.fn();
    (service as unknown as { logger: unknown }).logger = {
      warn,
      error,
      log: jest.fn(),
      debug: jest.fn(),
    };
    return { service, warn, error };
  }

  it('warns once at 80% and errors once on exhaustion, however many turns are refused afterwards', async () => {
    const { service, warn, error } = build();

    const decisions: Array<{ allowed: boolean }> = [];
    for (let i = 0; i < LIMIT + 5; i++) {
      decisions.push(await service.checkAndRecord('all', 'guest-day'));
    }

    expect(decisions.slice(0, LIMIT).every((d) => d.allowed)).toBe(true);
    expect(decisions.slice(LIMIT).every((d) => !d.allowed)).toBe(true);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({
      event: 'ai.guest_budget.warning',
      count: 8,
      limit: LIMIT,
    });

    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toMatchObject({
      event: 'ai.guest_budget.exhausted',
      limit: LIMIT,
    });
  });

  it('stays silent for every other tier', async () => {
    const { service, warn, error } = build();
    for (let i = 0; i < 40; i++) {
      await service.checkAndRecord('user-1', 'authenticated');
    }
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});
