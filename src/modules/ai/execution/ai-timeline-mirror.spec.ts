import { Logger } from '@nestjs/common';

import { AiTimelineMirror } from './ai-timeline-mirror';

/**
 * Audit S-13: an AI message that fails to reach the inbox timeline is counted
 * and logged at error level, and the AI turn still goes on (best effort).
 */
describe('AiTimelineMirror.mirrorToTimeline', () => {
  const build = (record: jest.Mock) => {
    const failures: string[] = [];
    const logger = { error: jest.fn(), warn: jest.fn() } as unknown as Logger;
    const mirror = new AiTimelineMirror(
      {} as never,
      {} as never,
      { recordChannelMessage: record } as never,
      {} as never,
      logger,
      (sender) => failures.push(sender),
    );
    return { mirror, failures, logger };
  };

  it('counts and logs a failed mirror, and does not throw', async () => {
    const { mirror, failures, logger } = build(
      jest.fn().mockRejectedValue(new Error('db down')),
    );
    await expect(
      mirror.mirrorToTimeline('t', 'c', 'BOT', 'hello'),
    ).resolves.toBeNull();
    expect(failures).toEqual(['BOT']);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('[ai-mirror]'),
    );
  });

  it('counts nothing when the mirror succeeds', async () => {
    const row = { id: 'm1' };
    const { mirror, failures, logger } = build(
      jest.fn().mockResolvedValue(row),
    );
    await expect(
      mirror.mirrorToTimeline('t', 'c', 'CUSTOMER', 'hi'),
    ).resolves.toBe(row);
    expect(failures).toEqual([]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('works without a counter (the default)', async () => {
    const mirror = new AiTimelineMirror(
      {} as never,
      {} as never,
      {
        recordChannelMessage: jest.fn().mockRejectedValue(new Error('x')),
      } as never,
      {} as never,
      { error: jest.fn() } as unknown as Logger,
    );
    await expect(
      mirror.mirrorToTimeline('t', 'c', 'BOT', 'x'),
    ).resolves.toBeNull();
  });
});
