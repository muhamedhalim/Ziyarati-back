import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DLQ_QUEUES, JOB, JobName } from './queue.constants';
import { JOB_AUTHZ_POLICY, OUTBOUND_JOBS } from './job-authorization.constants';
import {
  FEATURE_KEYS,
  FEATURE_REGISTRY,
} from '../modules/subscription-billing/feature-registry';

/**
 * The background half of "no clinic capability silently outside the registry".
 *
 * `controller-entitlement-coverage.spec.ts` proves every HTTP controller either
 * declares a capability or is an explicit, reviewed exemption. This proves the
 * same for background work, which is where the original gap was worst: there
 * was no reference to the access policy anywhere under `src/queue` or
 * `src/worker`, so a queued WhatsApp send, campaign fan-out or AI turn ran
 * happily for a tenant whose capability was switched off, suspended, or never
 * granted.
 *
 * A tenant-tier job with no `featureKey` is therefore a finding by default. The
 * two exemptions below are decisions, and each one is defended.
 */
const TENANT_JOBS_WITHOUT_A_CAPABILITY: ReadonlySet<JobName> = new Set<JobName>(
  [
    // Ships events the tenant was ALREADY entitled to produce. Gating delivery
    // would discard them after the fact, breaking the receiving system's view of
    // the world while preventing nothing — entitlement belongs on the capability
    // that produced the event, and that is where it is enforced.
    JOB.WEBHOOKS_DELIVER,
    // INGEST. Refusing inbound data for a blocked clinic destroys records it
    // never gets to see once access is restored. What the ingested data goes on
    // to DO is gated at the execution seam instead.
    JOB.INTEGRATION_INBOUND,
    // SYNC, same reasoning as WHATSAPP_WEBHOOK_PROCESS/INTEGRATION_INBOUND
    // above: this pulls the clinic's OWN WhatsApp Business App message
    // history/state from Meta. Refusing it for a suspended/unentitled tenant
    // does not protect anything (no send, no AI/messaging spend) — it only
    // leaves the number permanently unsynced once access is restored, and
    // Meta's docs are explicit that a sync cannot simply be re-run later
    // without re-onboarding.
    JOB.WHATSAPP_COEXISTENCE_SYNC,
    // NPHIES (spec 020). The entitlement, the tenant flag and `production_enabled` ARE enforced, but by the
    // transmit guard at send time (TransmitGuardService), not by the worker policy: a worker-level refusal fails the
    // job and burns BullMQ attempts, while the guard records a TRANSMISSION_DISABLED ledger event, leaves the message
    // state and its resend budget untouched and lets the maintenance sweep re-drive it. Covered by
    // transmit-guard.spec.ts and messaging-flow.real-data.spec.ts (T062).
    JOB.NPHIES_TRANSMIT,
    // NPHIES poll run (spec 020, Phase 6). Its processor does NOT exist yet. A poll is a message SENT to NPHIES, so
    // when the processor is written it must send through NphiesTransmitService (and therefore TransmitGuardService),
    // which enforces the entitlement, the tenant flag, the branch flag and production_enabled at send time; the
    // exemption is only that a worker-level refusal would burn queue attempts instead of recording a ledger event.
    // The test "NPHIES jobs without a worker gate are only consumed by reviewed processors" below fails the day a
    // processor for it appears, so that this decision is re-made with the code in front of the reviewer.
    JOB.NPHIES_POLL_RUN,
    JOB.NPHIES_INBOUND_APPLY,
  ],
);

describe('background job entitlement coverage', () => {
  const entries = Object.entries(JOB_AUTHZ_POLICY) as [
    JobName,
    (typeof JOB_AUTHZ_POLICY)[JobName],
  ][];

  it('every tenant-tier job either declares a capability or is an explicit exemption', () => {
    const ungated = entries
      .filter(
        ([name, policy]) =>
          policy?.tier === 'tenant' &&
          !policy.featureKey &&
          !TENANT_JOBS_WITHOUT_A_CAPABILITY.has(name),
      )
      .map(([name]) => name);

    expect(ungated).toEqual([]);
  });

  it('every declared job capability is a real registry key', () => {
    for (const [, policy] of entries) {
      if (!policy?.featureKey) continue;
      expect(FEATURE_KEYS).toContain(policy.featureKey);
    }
  });

  /**
   * An `alwaysOn` capability is never gated for anyone, so naming one on a job
   * would be a check that can never fail — the appearance of enforcement with
   * none of the substance.
   */
  it('no job gates on an always-on capability', () => {
    for (const [, policy] of entries) {
      if (!policy?.featureKey) continue;
      expect(FEATURE_REGISTRY[policy.featureKey].alwaysOn).not.toBe(true);
    }
  });

  /**
   * The two NPHIES jobs above that have no worker-level gate have no processor yet. This pins that fact: the day a
   * processor consumes either one, this test fails and the exemption must be reviewed against the real code (a poll
   * transmits and must go through the transmit guard; an inbound apply must not send anything).
   */
  it('NPHIES jobs without a worker gate are only consumed by reviewed processors', () => {
    const dir = join(__dirname, '..', 'worker', 'processors');
    // Reviewed in Phase 6 (T143, T145): the poll processor sends ONLY through PollService -> NphiesTransmitService (so the
    // transmit guard enforces the entitlement, the tenant flag, the branch flag and production_enabled at send time, and a
    // refusal is a ledger event); the inbound processor sends nothing (it re-applies a stored message through the dispatcher).
    const REVIEWED: Record<string, readonly string[]> = {
      'nphies.poll.run': ['nphies-poll.processor.ts'],
      'nphies.inbound.apply': ['nphies-inbound.processor.ts'],
    };
    const consumers = readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
      .filter((f) => {
        const src = readFileSync(join(dir, f), 'utf8');
        return (
          src.includes('JOB.NPHIES_POLL_RUN') ||
          src.includes('JOB.NPHIES_INBOUND_APPLY')
        );
      });
    expect(consumers.sort()).toEqual(
      [
        ...REVIEWED['nphies.inbound.apply'],
        ...REVIEWED['nphies.poll.run'],
      ].sort(),
    );
    expect(JOB.NPHIES_POLL_RUN).toBe('nphies.poll.run');
    expect(JOB.NPHIES_INBOUND_APPLY).toBe('nphies.inbound.apply');
  });

  it('keeps the exemption list free of stale entries', () => {
    for (const name of TENANT_JOBS_WITHOUT_A_CAPABILITY) {
      const policy = JOB_AUTHZ_POLICY[name];
      expect(policy).toBeDefined();
      expect(policy?.tier).toBe('tenant');
      expect(policy?.featureKey).toBeUndefined();
    }
  });

  /**
   * The grace-expired refusal reads the restriction off the decision the gate
   * already resolves for the job's capability — so an outbound job with no
   * `featureKey` would silently never be refused. Pin the pairing.
   */
  it('every outbound job is a registered tenant-tier job that declares a capability', () => {
    for (const name of OUTBOUND_JOBS) {
      const policy = JOB_AUTHZ_POLICY[name];
      expect(policy?.tier).toBe('tenant');
      expect(policy?.featureKey).toBeDefined();
    }
  });

  /**
   * `resolveJobAuthzPolicy` fails closed on an unregistered name, and
   * `WorkerAuthorizationService` turns that into a permanent rejection. That is
   * only protective if the registry actually covers the job names the codebase
   * enqueues — otherwise every run of a forgotten job type is a failed job.
   */
  it('registers a policy for every job name a worker can actually run', () => {
    // The four `*.dlq` names are PARKING names: jobs are `.add()`ed to a
    // dead-letter queue for inspection and admin replay, and no `Worker` ever
    // consumes one (see `DLQ_QUEUES` in queue.constants.ts). Nothing calls
    // `resolveJobAuthzPolicy` for them, so their absence from the registry is
    // correct rather than a gap — and asserting the exact set keeps that true:
    // a fifth DLQ, or a real job name slipping in here, fails this test.
    const dlqParks = new Set<string>(DLQ_QUEUES);
    const missing = (Object.values(JOB) as JobName[]).filter(
      (name) => !(name in JOB_AUTHZ_POLICY),
    );
    expect(missing.filter((name) => !dlqParks.has(name))).toEqual([]);
    expect([...missing].sort()).toEqual([...dlqParks].sort());
  });
});
