/**
 * NPHIES spec 020, task T147 (PRD-CHK019, RD-07): a LOCAL load test of the outbound and poll workers against the in-process
 * SIMULATOR at a PARAMETERISED tenant count. Synthetic data only, no AWS, no network. It drives the same services the
 * worker processors call (`NphiesTransmitService.transmit`, `PollService.run`) with a bounded worker concurrency, so the
 * numbers are the cost of OUR code and database path, not of NPHIES.
 *
 *   LOAD_TENANTS   clinics (default 6)           LOAD_MESSAGES   outbound messages per clinic (default 20)
 *   LOAD_WORKERS   concurrent workers (default 4)
 *
 * Every figure it prints is a PLANNING VALUE, not an NPHIES limit (OQ-NET-05 is unanswered, T148). The spec asserts only
 * invariants: every message is delivered exactly once, no byte is regenerated, one poll run is recorded per profile.
 * The last line it prints is the JSON that `docs/nphies/capacity.md` quotes.
 */
import { randomUUID } from 'node:crypto';

import { ClaimHarness, ClaimWorld } from '../test-support/claim-harness';

const TENANTS = Math.max(1, Number(process.env.LOAD_TENANTS ?? 6));
const MESSAGES = Math.max(1, Number(process.env.LOAD_MESSAGES ?? 20));
const WORKERS = Math.max(1, Number(process.env.LOAD_WORKERS ?? 4));

async function pool<T>(
  items: T[],
  workers: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        await fn(items[i]);
      }
    }),
  );
}
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length
    ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
    : 0;
};

jest.setTimeout(580_000);

describe('NPHIES worker load, local, simulator only (T147)', () => {
  const H = new ClaimHarness();
  const worlds: ClaimWorld[] = [];

  beforeAll(async () => {
    await H.start();
    for (let i = 0; i < TENANTS; i++) {
      worlds.push(
        await H.mkWorld(
          `ld${i}`,
          `SYNTH-IDENTITY-95${String(i).padStart(8, '0')}`,
        ),
      );
    }
  });
  afterAll(async () => {
    await H.stop();
  });

  it('delivers every queued message exactly once, polls every profile once, and records throughput and lag', async () => {
    // ---- outbound: create TENANTS x MESSAGES frozen messages (eligibility checks), then drain them with WORKERS workers ----
    const createdAt = Date.now();
    const jobs: Array<{ tenant: string; messageId: string }> = [];
    for (const w of worlds) {
      for (let m = 0; m < MESSAGES; m++) {
        const { check } = await H.eligibility.start(
          w.tenant,
          H.USER,
          {
            customerId: w.customer,
            coverageId: w.coverage,
            purpose: 'validation',
          } as never,
          randomUUID(),
        );
        const [row] = await H.ds.query(
          `SELECT outbound_message_id FROM nphies_eligibility_checks WHERE id = $1`,
          [check.id],
        );
        jobs.push({ tenant: w.tenant, messageId: row.outbound_message_id });
      }
    }
    const setupMs = Date.now() - createdAt;

    const lags: number[] = [];
    const t0 = Date.now();
    await pool(jobs, WORKERS, async (j) => {
      const r = await H.transmit.transmit(j.tenant, j.messageId);
      await H.eligibility.applyOutcomeForMessage(j.tenant, j.messageId);
      expect(r).toEqual({ result: 'SENT', state: 'DELIVERED' });
      // the whole burst is queued at t0, so a message's lag is the time until it is delivered
      lags.push(Date.now() - t0);
    });
    const outboundMs = Date.now() - t0;

    const states = await H.ds.query(
      `SELECT state, count(*)::int AS n FROM nphies_messages WHERE "tenantId" = ANY($1) AND direction = 'OUTBOUND' GROUP BY state`,
      [worlds.map((w) => w.tenant)],
    );
    expect(states).toEqual([{ state: 'DELIVERED', n: TENANTS * MESSAGES }]);
    const sent = H.gateway.received.filter(
      (r) => r.event === 'eligibility-request',
    );
    expect(sent).toHaveLength(TENANTS * MESSAGES); // exactly one transmit per message: nothing resent, nothing regenerated

    // ---- poll: one run per profile with WORKERS workers ----
    const p0 = Date.now();
    const reports: string[] = [];
    await pool(worlds, WORKERS, async (w) => {
      reports.push(
        (await H.polls.run(w.tenant, w.profile, 'SCHEDULED')).result,
      );
    });
    const pollMs = Date.now() - p0;
    expect(reports).toEqual(Array(TENANTS).fill('OK'));
    const runs = await H.ds.query(
      `SELECT count(*)::int AS n FROM nphies_poll_runs WHERE "tenantId" = ANY($1)`,
      [worlds.map((w) => w.tenant)],
    );
    expect(runs[0].n).toBe(TENANTS);

    const result = {
      label: 'planning value, not an NPHIES limit',
      tenants: TENANTS,
      messagesPerTenant: MESSAGES,
      workers: WORKERS,
      outbound: {
        messages: jobs.length,
        seconds: Number((outboundMs / 1000).toFixed(2)),
        messagesPerSecond: Number(
          (jobs.length / (outboundMs / 1000)).toFixed(1),
        ),
        queueLagMsP50: pct(lags, 50),
        queueLagMsP95: pct(lags, 95),
        queueLagMsMax: Math.max(...lags),
      },
      poll: {
        runs: TENANTS,
        seconds: Number((pollMs / 1000).toFixed(2)),
        runsPerSecond: Number((TENANTS / (pollMs / 1000)).toFixed(1)),
      },
      setupSeconds: Number((setupMs / 1000).toFixed(2)),
    };
    process.stdout.write(`\nNPHIES_LOAD_RESULT ${JSON.stringify(result)}\n`);
  });
});
