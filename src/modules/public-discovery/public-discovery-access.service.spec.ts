import { PublicDiscoveryAccessService } from './public-discovery-access.service';

/**
 * `refresh()` promises "resolves when the table reflects the decisions". The regression covered
 * here: a round already in flight (computed under the OLD billing mode) is followed by a second
 * round that another caller (the access-invalidation listener) starts for the new mode. The
 * explicit `refresh()` used to return as soon as nothing was pending - while that second round was
 * still writing - so a caller read the stale table (public-discovery-access e2e, "FREE mode hides
 * nobody", run 45211354477).
 */
describe('PublicDiscoveryAccessService.refresh', () => {
  const deferred = <T = void>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  };
  const flushMicrotasks = () => new Promise((r) => setImmediate(r));

  it('does not resolve while a round started by someone else for the same change is still writing', async () => {
    const roundA = deferred(); // the first round's access decision, held open
    const roundBWrite = deferred(); // the second round's table write, held open
    let transactions = 0;

    const runner = {
      connect: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue([{ got: true }]),
      release: jest.fn().mockResolvedValue(undefined),
    };
    const dataSource = {
      createQueryRunner: jest.fn(() => runner),
      query: jest.fn().mockResolvedValue([{ id: 'tenant-1' }]),
      transaction: jest.fn(async (work: (m: unknown) => Promise<void>) => {
        transactions += 1;
        if (transactions === 2) await roundBWrite.promise;
        await work({ query: jest.fn().mockResolvedValue(undefined) });
      }),
    };
    const access = {
      resolve: jest.fn(async () => {
        await roundA.promise;
        return { allowed: false };
      }),
    };
    const mode = { isPaidMode: jest.fn().mockResolvedValue(true) };
    let invalidate: (tenantId: string) => void = () => undefined;
    const cache = {
      onInvalidate: jest.fn((l: (tenantId: string) => void) => {
        invalidate = l;
      }),
    };

    const service = new PublicDiscoveryAccessService(
      dataSource as never,
      access as never,
      mode as never,
      cache as never,
    );
    service.onModuleInit();

    service.touch(); // round A: PAID, blocked on the access decision
    await flushMicrotasks();
    expect(access.resolve).toHaveBeenCalledTimes(1);

    mode.isPaidMode.mockResolvedValue(false); // the operator flips the mode…
    invalidate('*'); // …and the invalidation listener queues a full refresh

    let refreshed = false;
    const refresh = service.refresh().then(() => (refreshed = true));

    roundA.resolve(); // round A ends; the listener's loop starts round B, which blocks in its write
    await flushMicrotasks();
    await flushMicrotasks();
    expect(transactions).toBe(2);
    expect(refreshed).toBe(false); // B has not written yet: refresh() must still be waiting

    roundBWrite.resolve();
    await refresh;
    expect(refreshed).toBe(true);
    expect(transactions).toBe(2); // no extra round was needed
  });
});
