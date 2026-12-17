import { QueueState } from '../../entities/enums';
import { startLiveQueueEntry } from './queue-entry-close';

/**
 * "Start consultation" ends the wait wherever it is clicked. When the
 * appointment page (not the queue) starts the visit, the checked-in entry must
 * follow — once, never overwriting an earlier start.
 */
describe('startLiveQueueEntry', () => {
  function manager(returned: unknown) {
    return { query: jest.fn().mockResolvedValue(returned) };
  }

  it('moves only a checked-in, not-yet-started entry to IN_CONSULTATION, keeping an existing started_at', async () => {
    const m = manager([[{ id: 'e1' }], 1]);
    await expect(startLiveQueueEntry(m as never, 't1', 'a1')).resolves.toBe(1);

    const [sql, params] = m.query.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual(['t1', 'a1']);
    expect(sql).toContain(`"state" = '${QueueState.IN_CONSULTATION}'`);
    expect(sql).toContain('"started_at" = COALESCE("started_at", now())');
    expect(sql).toContain('"arrived_at" IS NOT NULL');
    // Only the waiting-line states: an entry the queue's Start already
    // claimed (IN_CONSULTATION) or a closed one is never touched again.
    const states = /"state" IN \(([^)]*)\)/.exec(sql)?.[1] ?? '';
    expect(states).toContain(QueueState.WAITING);
    expect(states).toContain(QueueState.CALLED);
    expect(states).toContain(QueueState.SKIPPED);
    for (const s of [
      QueueState.IN_CONSULTATION,
      QueueState.NOT_ARRIVED,
      QueueState.COMPLETED,
      QueueState.CANCELLED,
      QueueState.NO_SHOW,
    ]) {
      expect(states).not.toContain(`'${s}'`);
    }
    expect(sql).toMatch(/"tenantId" = \$1 AND "appointmentId" = \$2/);
  });

  it('is a no-op (0) for a visit with no live checked-in entry', async () => {
    await expect(
      startLiveQueueEntry(manager([[], 0]) as never, 't1', 'a1'),
    ).resolves.toBe(0);
  });
});
