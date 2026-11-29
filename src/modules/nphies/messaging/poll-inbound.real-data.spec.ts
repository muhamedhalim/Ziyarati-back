/**
 * NPHIES spec 020, tasks T143, T145, T149, T150 (quickstart Q9, Q10, Q30, Q32, Q47): the poll run, the inbound dispatcher,
 * the status check and the STALLED resolution, against REAL Postgres and the SIMULATOR (scripted answers built by the same
 * `fhir/` builders). Synthetic data only; the per-profile lock is a faithful in-memory stand-in (acquire, release, renew).
 */
import { randomUUID } from 'node:crypto';

import { NphiesPollProcessor } from '../../../worker/processors/nphies-poll.processor';
import { JOB, QUEUE } from '../../../queue/queue.constants';
const synthetic = (value: string) => ({
  value,
  section: 'simulated candidate',
  status: 'UNRESOLVED' as const,
});
import {
  claimResponseBundle,
  taskResponseBundle,
} from '../test-support/authorization-fixtures';
import { ClaimHarness, ClaimWorld } from '../test-support/claim-harness';
import {
  communicationRequestBundle,
  genericInboundBundle,
  innerOf,
  pollResponseBundle,
  reconciliationBundle,
} from '../test-support/reconciliation-fixtures';
import { NphiesGatewayFactory } from '../transport/nphies-gateway.factory';
import { NphiesTransmitService } from './nphies-transmit.service';
import { PollService } from './poll.service';

class FakeLock {
  private held = new Map<string, string>();
  async acquire(key: string): Promise<string | null> {
    if (this.held.has(key)) return null;
    const token = randomUUID();
    this.held.set(key, token);
    return token;
  }
  async release(key: string, token: string): Promise<void> {
    if (this.held.get(key) === token) this.held.delete(key);
  }
  async renew(key: string, token: string): Promise<boolean> {
    return this.held.get(key) === token;
  }
  holdForever(key: string) {
    this.held.set(key, 'someone-else');
  }
}

describe('NPHIES poll, inbound dispatch, status check and STALLED — real Postgres + simulator', () => {
  const H = new ClaimHarness();
  let A: ClaimWorld;
  let B: ClaimWorld;

  const submitClaim = async (w: ClaimWorld = A) => {
    const appt = await H.appointment(w, 1);
    const { claim } = await H.claims.create(
      w.tenant,
      H.USER,
      {
        appointmentId: appt.id,
        coverageId: w.coverage,
        claimType: 'PROFESSIONAL',
        diagnosisCodeIds: [w.diagnosisId],
        practitionerIdentityIds: [w.practitioner],
      },
      randomUUID(),
    );
    await H.claims.submit(w.tenant, H.USER, claim.id);
    return claim.id as string;
  };
  const claimBody = (o: Parameters<typeof claimResponseBundle>[1]) => ({
    kind: 'BODY' as const,
    body: (h: string) => claimResponseBundle(h, { ...o, forClaim: true }),
  });
  const stallClaim = async (w: ClaimWorld = A) => {
    const id = await submitClaim(w);
    H.gateway.script(
      'claim-request',
      { kind: 'NO_RESPONSE' },
      { kind: 'NO_RESPONSE' },
      { kind: 'NO_RESPONSE' },
      { kind: 'NO_RESPONSE' },
    );
    const message = await H.messageOf(id);
    for (let i = 0; i < 4; i++) await H.driveMessage(w.tenant, message.id);
    await H.ledger.markStalled(
      w.tenant,
      message.id,
      'RECOVERY_STEPS_EXHAUSTED',
    );
    await H.claims.applyOutcomeForMessage(w.tenant, message.id);
    expect((await H.rowOf(id)).status).toBe('STALLED');
    return id;
  };
  const pollAnswer = (inner: Array<{ bytes: Buffer }>) => ({
    kind: 'BODY' as const,
    body: (h: string) =>
      pollResponseBundle(
        h,
        inner.map((i) => innerOf(i.bytes)),
      ),
  });
  const quarantineCount = async (w: ClaimWorld) =>
    Number(
      (
        await H.ds.query(
          `SELECT count(*)::int AS n FROM nphies_quarantine WHERE "tenantId" = $1`,
          [w.tenant],
        )
      )[0].n,
    );
  const lastRun = async (w: ClaimWorld) =>
    (
      await H.ds.query(
        `SELECT * FROM nphies_poll_runs WHERE "tenantId" = $1 ORDER BY created_at DESC LIMIT 1`,
        [w.tenant],
      )
    )[0];

  beforeAll(async () => {
    await H.start();
    A = await H.mkWorld('pa', 'SYNTH-IDENTITY-7000000001');
    B = await H.mkWorld('pb', 'SYNTH-IDENTITY-7000000002');
  });
  beforeEach(() => {
    H.gateway.reset();
    H.switches.entitlement = true;
    H.switches.flag = true;
    H.auditStub.record.mockClear();
  });
  afterAll(async () => {
    await H.stop();
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('poll run (T142, T143, Q30)', () => {
    it('sends ONE poll Task with the inputs, records a PHI-free run, and dispatches what came back', async () => {
      const claimId = await submitClaim();
      const message = await H.messageOf(claimId);
      H.gateway.script(
        'claim-request',
        claimBody({ outcome: 'queued', itemSequences: [1] }),
      );
      await H.driveMessage(A.tenant, message.id);
      expect((await H.rowOf(claimId)).status).toBe('PENDING_AT_PAYER');

      const result = claimResponseBundle(message.message_header_id, {
        outcome: 'complete',
        decision: 'SYNTH-APPROVED',
        itemSequences: [1],
        seed: 'polled',
        forClaim: true,
      });
      const comm = communicationRequestBundle({
        seed: `c-${randomUUID()}`,
        about: {
          system: (await H.rowOf(claimId)).identifier_system,
          value: (await H.rowOf(claimId)).identifier_value,
        },
      });
      H.gateway.script('poll-request', pollAnswer([{ bytes: result }, comm]));
      const report = await H.polls.run(A.tenant, A.profile, 'MANUAL', {
        inputs: {
          includeTypes: ['claim-response', 'communication-request'],
          count: 25,
        },
      });
      expect(report).toMatchObject({
        result: 'OK',
        messagesReceived: 2,
        applied: 2,
        quarantined: 0,
      });

      const sent = H.gateway.received.filter((r) => r.event === 'poll-request');
      expect(sent).toHaveLength(1);
      const task = JSON.parse(sent[0].body.toString('utf8')).entry[1].resource;
      expect(task.input.map((i: any) => i.type.coding[0].code)).toEqual([
        'include-message-type',
        'include-message-type',
        'count',
      ]);
      expect(task.input[2].valuePositiveInt).toBe(25);

      // queued, then polled: the claim is adjudicated by the polled answer; a communication request about it then asks for info
      const row = await H.rowOf(claimId);
      expect(['ADJUDICATED', 'INFO_REQUESTED']).toContain(row.status);
      const adj = await H.ds.query(
        `SELECT processing_outcome FROM nphies_adjudications WHERE subject_id = $1 ORDER BY received_at`,
        [claimId],
      );
      expect(adj.map((a: any) => a.processing_outcome)).toEqual([
        'queued',
        'complete',
      ]);

      const run = await lastRun(A);
      expect(run).toMatchObject({
        trigger_kind: 'MANUAL',
        result: 'OK',
        messages_received: 2,
      });
      expect(JSON.stringify(run.filters)).not.toMatch(/SYNTH|identity|member/i);
      expect(run.finished_at).not.toBeNull();
    });

    it('T146: delivery by poll sends NO acknowledgement (V2.7 §6.3.6, Table 27), and a message the queue delivers again is applied once', async () => {
      const claimId = await submitClaim();
      const message = await H.messageOf(claimId);
      H.gateway.script(
        'claim-request',
        claimBody({ outcome: 'queued', itemSequences: [1] }),
      );
      await H.driveMessage(A.tenant, message.id);
      const result = claimResponseBundle(message.message_header_id, {
        outcome: 'complete',
        decision: 'SYNTH-APPROVED',
        itemSequences: [1],
        seed: 'redelivered',
        forClaim: true,
      });
      const outbound = async () =>
        Number(
          (
            await H.ds.query(
              `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND direction = 'OUTBOUND'`,
              [A.tenant],
            )
          )[0].n,
        );
      const adjudications = async () =>
        Number(
          (
            await H.ds.query(
              `SELECT count(*)::int AS n FROM nphies_adjudications WHERE subject_id = $1`,
              [claimId],
            )
          )[0].n,
        );
      const outBefore = await outbound();
      H.gateway.script('poll-request', pollAnswer([{ bytes: result }]));
      await H.polls.run(A.tenant, A.profile, 'MANUAL');
      const afterFirst = await adjudications();
      // exactly one new outbound message: the poll Task itself. Nothing acknowledges the delivered ClaimResponse.
      expect(await outbound()).toBe(outBefore + 1);
      // the queue delivers the SAME message again (as it would if an acknowledgement were missing): applied once
      H.gateway.script('poll-request', pollAnswer([{ bytes: result }]));
      await H.polls.run(A.tenant, A.profile, 'MANUAL');
      expect(await adjudications()).toBe(afterFirst);
      expect(await outbound()).toBe(outBefore + 2);
      expect(
        H.gateway.received.filter(
          (r) => r.event !== 'poll-request' && r.event !== 'claim-request',
        ).length,
      ).toBe(0);
    });

    it('a poll with no inputs asks for the default count; a poll that gets no answer is recorded and never resent as a new poll', async () => {
      H.gateway.script('poll-request', { kind: 'NO_RESPONSE' });
      const r = await H.polls.run(A.tenant, A.profile, 'SCHEDULED');
      expect(r.result).toBe('NO_RESPONSE');
      const sent = H.gateway.received.filter((x) => x.event === 'poll-request');
      expect(sent).toHaveLength(1);
      const task = JSON.parse(sent[0].body.toString('utf8')).entry[1].resource;
      expect(task.input.map((i: any) => i.type.coding[0].code)).toEqual([
        'count',
      ]);
      expect((await lastRun(A)).result).toBe('NO_RESPONSE');
    });

    it('is refused outside the simulator: the Task literals are unresolved, so no poll leaves the process', async () => {
      const refused = {
        environment: 'oba' as const,
        transmit: async () => {
          throw new Error('nothing may be sent');
        },
      };
      const factory = new NphiesGatewayFactory([refused as never], {
        environment: 'oba',
        nodeEnv: 'test',
      });
      const polls = new PollService(
        H.ds,
        H.ledger,
        H.transmit as NphiesTransmitService,
        factory,
        H.inbound,
      );
      expect((await polls.run(A.tenant, A.profile, 'MANUAL')).result).toBe(
        'REFUSED_UNCONFIRMED',
      );
      expect((await lastRun(A)).result).toBe('REFUSED_UNCONFIRMED');
      const off = new PollService(
        H.ds,
        H.ledger,
        H.transmit as NphiesTransmitService,
        new NphiesGatewayFactory([], {
          environment: 'disabled',
          nodeEnv: 'test',
        }),
        H.inbound,
      );
      expect((await off.run(A.tenant, A.profile, 'MANUAL')).result).toBe(
        'DISABLED',
      );
      expect(
        H.gateway.received.filter((r) => r.event === 'poll-request'),
      ).toHaveLength(0);
    });

    it('two concurrent runs for ONE profile: one runs, one is recorded as skipped (Q10); another profile is not blocked', async () => {
      const lock = new FakeLock();
      const proc = new NphiesPollProcessor(
        H.polls,
        { activeTenantIdsPage: async () => [] } as never,
        { assertAuthorized: async () => undefined } as never,
        lock as never,
      );
      H.gateway.script('poll-request', pollAnswer([]), pollAnswer([]));
      const job = (w: ClaimWorld) =>
        ({
          name: JOB.NPHIES_POLL_RUN,
          data: {
            tenantId: w.tenant,
            profileId: w.profile,
            trigger: 'SCHEDULED',
          },
        }) as never;
      const before = Number(
        (
          await H.ds.query(
            `SELECT count(*)::int AS n FROM nphies_poll_runs WHERE "tenantId" = $1`,
            [A.tenant],
          )
        )[0].n,
      );
      const [x, y, other] = await Promise.all([
        proc.process(job(A)),
        proc.process(job(A)),
        proc.process(job(B)),
      ]);
      const skipped = [x, y].filter((r: any) => r?.skipped);
      expect(skipped).toHaveLength(1);
      const runs = await H.ds.query(
        `SELECT result FROM nphies_poll_runs WHERE "tenantId" = $1 ORDER BY created_at`,
        [A.tenant],
      );
      expect(runs.length - before).toBe(2);
      expect(
        runs
          .map((r: any) => r.result)
          .slice(before)
          .sort(),
      ).toEqual(['OK', 'SKIPPED_LOCKED']);
      expect((other as any).result).toBe('OK');
      lock.holdForever(`lock:nphies-poll:${A.profile}`);
      expect(await proc.process(job(A))).toEqual({ skipped: true });
    });

    it('the manual check is rate limited per clinic (429) and refuses a profile of another clinic', async () => {
      const now = new Date();
      for (let i = 0; i < 5; i++) {
        const r = await H.polls.enqueueManual(
          B.tenant,
          B.profile,
          new Date(now.getTime() + i),
        );
        expect(r.queued).toBe(true);
      }
      expect(
        await H.reason(
          H.polls.enqueueManual(
            B.tenant,
            B.profile,
            new Date(now.getTime() + 10),
          ),
        ),
      ).toBe('NPHIES_POLL_RATE_LIMITED');
      expect(
        (
          await H.polls.enqueueManual(
            A.tenant,
            A.profile,
            new Date(now.getTime() + 20),
          )
        ).queued,
      ).toBe(true);
      expect(await H.reason(H.polls.enqueueManual(A.tenant, B.profile))).toBe(
        'NPHIES_PROFILE_NOT_FOUND',
      );
      // the window moves on: the earlier runs are now older than the window
      await H.ds.query(
        `UPDATE outbox_jobs SET created_at = created_at - interval '11 minutes' WHERE payload->>'tenantId' = $1 AND payload->>'trigger' = 'MANUAL'`,
        [B.tenant],
      );
      expect(
        (
          await H.polls.enqueueManual(
            B.tenant,
            B.profile,
            new Date(now.getTime() + 30),
          )
        ).queued,
      ).toBe(true);
      const job = (
        await H.ds.query(
          `SELECT queue, job_name, payload FROM outbox_jobs WHERE payload->>'tenantId' = $1 AND queue = $2 LIMIT 1`,
          [B.tenant, QUEUE.NPHIES_POLL],
        )
      )[0];
      expect(job).toMatchObject({
        queue: QUEUE.NPHIES_POLL,
        job_name: JOB.NPHIES_POLL_RUN,
      });
      expect(Object.keys(job.payload).sort()).toEqual([
        'profileId',
        'tenantId',
        'trigger',
      ]);
    });

    it('the fan-out queues one run per ACTIVE profile per slot, and a repeated tick queues nothing new', async () => {
      await H.ds.query(
        `UPDATE nphies_provider_profiles SET status = 'DRAFT' WHERE id = $1`,
        [A.profile],
      );
      expect(await H.polls.enqueueScheduledRuns([A.tenant], 'slot-1')).toBe(0);
      await H.ds.query(
        `UPDATE nphies_provider_profiles SET status = 'ACTIVE' WHERE id = $1`,
        [A.profile],
      );
      expect(await H.polls.enqueueScheduledRuns([A.tenant], 'slot-1')).toBe(1);
      expect(await H.polls.enqueueScheduledRuns([A.tenant], 'slot-1')).toBe(0);
      expect(await H.polls.enqueueScheduledRuns([A.tenant], 'slot-2')).toBe(1);
      await H.ds.query(
        `UPDATE nphies_provider_profiles SET status = 'DRAFT' WHERE id = $1`,
        [A.profile],
      );
    });

    it('a response tagged "queued messages" queues ONE TAG_QUEUED_MESSAGES run for that profile', async () => {
      const claimId = await submitClaim();
      H.gateway.script('claim-request', {
        kind: 'BODY',
        body: (h: string) => {
          const doc = JSON.parse(
            claimResponseBundle(h, {
              outcome: 'queued',
              itemSequences: [1],
              forClaim: true,
            }).toString('utf8'),
          );
          doc.meta = { tag: [{ code: 'queued-messages' }] };
          return Buffer.from(JSON.stringify(doc), 'utf8');
        },
      });
      const message = await H.messageOf(claimId);
      await H.driveMessage(A.tenant, message.id);
      await H.mirror.applyOutcomeForMessage(A.tenant, message.id);
      const rows = await H.ds.query(
        `SELECT payload FROM outbox_jobs WHERE queue = $1 AND payload->>'tenantId' = $2 AND payload->>'trigger' = 'TAG_QUEUED_MESSAGES'`,
        [QUEUE.NPHIES_POLL, A.tenant],
      );
      expect(rows).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('inbound dispatch (T145, Q9)', () => {
    const ctx = (w = A) => [w.tenant, w.profile, 'simulated'] as const;

    it('Advanced Authorization, a fraud notification and a payer-directed request are quarantined with NO business effect', async () => {
      const claimId = await submitClaim();
      const before = await H.rowOf(claimId);
      const types: Array<[string, string]> = [
        ['advanced-authorization', 'ClaimResponse'],
        ['fraud-notification', 'Communication'],
        ['claim-request', 'Claim'],
        ['eligibility-request', 'CoverageEligibilityRequest'],
      ];
      for (const [code, focusType] of types) {
        const m = genericInboundBundle({
          seed: `${code}-${randomUUID()}`,
          event: synthetic(code),
          focusType,
        });
        const r = await H.inbound.dispatch(...ctx(), m.bytes);
        expect(r).toEqual({ type: code, result: 'QUARANTINED' });
      }
      const q = await H.ds.query(
        `SELECT reason, sanitized_summary FROM nphies_quarantine WHERE "tenantId" = $1 AND sanitized_summary LIKE 'OUT_OF_SCOPE_TYPE:%'`,
        [A.tenant],
      );
      expect(q.map((r: any) => r.sanitized_summary).sort()).toEqual([
        'OUT_OF_SCOPE_TYPE:advanced-authorization',
        'OUT_OF_SCOPE_TYPE:claim-request',
        'OUT_OF_SCOPE_TYPE:eligibility-request',
        'OUT_OF_SCOPE_TYPE:fraud-notification',
      ]);
      expect(await H.rowOf(claimId)).toEqual(before);
      expect(
        await H.ds.query(
          `SELECT 1 FROM nphies_adjudications WHERE subject_id = $1`,
          [claimId],
        ),
      ).toHaveLength(0);
    });

    it('a Task response delivered by poll and an unknown type are quarantined; a replay adds no second quarantine item', async () => {
      const m = genericInboundBundle({
        seed: `cr-${randomUUID()}`,
        event: synthetic('cancel-response'),
        focusType: 'Task',
      });
      expect(await H.inbound.dispatch(...ctx(), m.bytes)).toEqual({
        type: 'cancel-response',
        result: 'QUARANTINED',
      });
      const n1 = await quarantineCount(A);
      expect(await H.inbound.dispatch(...ctx(), m.bytes)).toEqual({
        type: 'cancel-response',
        result: 'QUARANTINED',
      });
      expect(await quarantineCount(A)).toBe(n1);
      const s = (
        await H.ds.query(
          `SELECT sanitized_summary FROM nphies_quarantine WHERE "tenantId" = $1 ORDER BY created_at DESC LIMIT 1`,
          [A.tenant],
        )
      )[0];
      expect(s.sanitized_summary).toBe(
        'UNSUPPORTED_POLLED_TYPE:cancel-response',
      );
      const u = genericInboundBundle({
        seed: `u-${randomUUID()}`,
        event: synthetic('something-new'),
        focusType: 'Basic',
      });
      expect((await H.inbound.dispatch(...ctx(), u.bytes)).result).toBe(
        'QUARANTINED',
      );
    });

    it('invalid JSON and a message without GUID ids are INVALID and store nothing', async () => {
      const before = await quarantineCount(A);
      expect(
        (await H.inbound.dispatch(...ctx(), Buffer.from('not json'))).result,
      ).toBe('INVALID');
      expect(
        (
          await H.inbound.dispatch(
            ...ctx(),
            Buffer.from(
              JSON.stringify({
                resourceType: 'Bundle',
                type: 'message',
                entry: [],
              }),
            ),
          )
        ).result,
      ).toBe('INVALID');
      expect(await quarantineCount(A)).toBe(before);
    });

    it('a ClaimResponse that answers no message of this clinic is quarantined as NO_MATCH, and another clinic cannot be reached', async () => {
      const claimId = await submitClaim(B);
      const messageB = await H.messageOf(claimId);
      const foreign = claimResponseBundle(messageB.message_header_id, {
        outcome: 'complete',
        decision: 'SYNTH-APPROVED',
        itemSequences: [1],
        seed: 'foreign',
        forClaim: true,
      });
      const r = await H.inbound.dispatch(...ctx(A), foreign);
      expect(r).toEqual({ type: 'claim-response', result: 'QUARANTINED' });
      expect(
        await H.ds.query(
          `SELECT 1 FROM nphies_adjudications WHERE subject_id = $1`,
          [claimId],
        ),
      ).toHaveLength(0);
      expect((await H.rowOf(claimId)).status).toBe('SUBMITTED');
    });

    it('a payment advice and a communication request reach their owners, and a replay is idempotent', async () => {
      const claimId = await submitClaim();
      const row = await H.rowOf(claimId);
      const about = {
        system: row.identifier_system,
        value: row.identifier_value,
      };
      const comm = communicationRequestBundle({
        seed: `cm-${randomUUID()}`,
        about,
      });
      expect(await H.inbound.dispatch(...ctx(), comm.bytes)).toEqual({
        type: 'communication-request',
        result: 'APPLIED',
      });
      expect(await H.inbound.dispatch(...ctx(), comm.bytes)).toMatchObject({
        type: 'communication-request',
      });
      expect(
        Number(
          (
            await H.ds.query(
              `SELECT count(*)::int AS n FROM nphies_communications WHERE "tenantId" = $1 AND about_id = $2`,
              [A.tenant, claimId],
            )
          )[0].n,
        ),
      ).toBe(1);
      const rec = reconciliationBundle({
        seed: `rc-${randomUUID()}`,
        amount: 5,
        details: [{ claimIdentifier: about, amount: 5 }],
        payerLicence: A.payerLicence,
      });
      const first = await H.inbound.dispatch(...ctx(), rec.bytes);
      expect(first.type).toBe('payment-reconciliation');
      const again = await H.inbound.dispatch(...ctx(), rec.bytes);
      expect(again.result).toBe('DUPLICATE');
    });
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('status check (T149, Q32) and STALLED (T150, Q47)', () => {
    it('a STALLED claim leaves that state only through a parsed response to a status check, read by content', async () => {
      const id = await stallClaim();
      expect(await H.stalled.list(A.tenant)).toEqual([
        expect.objectContaining({
          aboutType: 'CLAIM',
          id,
          attempts: 4,
          businessStatus: 'STALLED',
        }),
      ]);
      const { created } = await H.claims.statusCheck(A.tenant, H.USER, id);
      expect(created).toBe(true);
      expect((await H.rowOf(id)).status).toBe('STALLED');
      H.gateway.script(
        'status-check',
        claimBody({
          outcome: 'complete',
          decision: 'SYNTH-PARTIALLY-APPROVED',
          itemSequences: [1],
          seed: 'status',
        }),
      );
      const statusMessage = (
        await H.ds.query(
          `SELECT id FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'status-check'`,
          [A.tenant],
        )
      )[0];
      await H.driveMessage(A.tenant, statusMessage.id);
      expect(await H.claims.get(A.tenant, id)).toMatchObject({
        status: 'ADJUDICATED',
        decision: 'PARTIALLY_APPROVED',
      });
      expect(await H.stalled.list(A.tenant)).toEqual([]);
      // the original message was never regenerated: still exactly one claim-request, exactly the four sends
      const claimMsgs = await H.ds.query(
        `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'claim-request' AND direction = 'OUTBOUND' AND focal_identifier_value = $2`,
        [A.tenant, (await H.rowOf(id)).identifier_value],
      );
      expect(claimMsgs[0].n).toBe(1);
    });

    it('an answer without a ClaimResponse (a Task) changes nothing: the claim stays STALLED', async () => {
      const id = await stallClaim();
      await H.claims.statusCheck(A.tenant, H.USER, id);
      H.gateway.script('status-check', {
        kind: 'BODY',
        body: (h: string) =>
          taskResponseBundle(h, { status: 'completed' } as never),
      });
      const m = (
        await H.ds.query(
          `SELECT id FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'status-check' ORDER BY created_at DESC LIMIT 1`,
          [A.tenant],
        )
      )[0];
      await H.driveMessage(A.tenant, m.id);
      expect((await H.claims.get(A.tenant, id)).status).toBe('STALLED');
    });

    it('with no answer the status check is resent EXACTLY (same bytes), and a status check is never polled', async () => {
      const id = await submitClaim();
      H.gateway.script(
        'claim-request',
        claimBody({ outcome: 'queued', itemSequences: [1] }),
      );
      await H.driveMessage(A.tenant, (await H.messageOf(id)).id);
      await H.claims.statusCheck(A.tenant, H.USER, id);
      const m = (
        await H.ds.query(
          `SELECT id FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'status-check' ORDER BY created_at DESC LIMIT 1`,
          [A.tenant],
        )
      )[0];
      H.gateway.script(
        'status-check',
        { kind: 'NO_RESPONSE' },
        { kind: 'NO_RESPONSE' },
      );
      await H.driveMessage(A.tenant, m.id);
      await H.driveMessage(A.tenant, m.id);
      const bodies = H.gateway.received
        .filter((r) => r.event === 'status-check')
        .map((r) => r.body);
      expect(bodies.length).toBeGreaterThanOrEqual(2);
      for (const b of bodies) expect(b.equals(bodies[0])).toBe(true);
      expect(
        H.gateway.received.filter((r) => r.event === 'poll-request'),
      ).toHaveLength(0);
    });

    it('is refused 409 while one is in flight, before anything was sent and for a cancelled claim; another clinic gets 404; outside the simulator the D-PS-01 gate applies', async () => {
      const id = await submitClaim();
      expect(await H.reason(H.claims.statusCheck(A.tenant, H.USER, id))).toBe(
        'OK',
      );
      expect(await H.reason(H.claims.statusCheck(A.tenant, H.USER, id))).toBe(
        'NPHIES_CLAIM_STATE',
      );
      expect(await H.reason(H.claims.statusCheck(B.tenant, H.USER, id))).toBe(
        'NPHIES_CLAIM_NOT_FOUND',
      );
      expect(
        await H.reason(H.claimsOba.statusCheck(A.tenant, H.USER, id)),
      ).toBe('NPHIES_CLAIM_PATIENT_SHARE_GATE');
      const appt = await H.appointment(A, 1);
      const { claim } = await H.claims.create(
        A.tenant,
        H.USER,
        {
          appointmentId: appt.id,
          coverageId: A.coverage,
          claimType: 'PROFESSIONAL',
          diagnosisCodeIds: [A.diagnosisId],
          practitionerIdentityIds: [A.practitioner],
        },
        randomUUID(),
      );
      expect(
        await H.reason(H.claims.statusCheck(A.tenant, H.USER, claim.id)),
      ).toBe('NPHIES_CLAIM_STATE');
      await H.ds.query(
        `UPDATE nphies_claims SET status = 'CANCELLED' WHERE id = $1`,
        [id],
      );
      expect(await H.reason(H.claims.statusCheck(A.tenant, H.USER, id))).toBe(
        'NPHIES_CLAIM_STATE',
      );
    });

    it('an operator note is audited and sets NO outcome; a focused poll is queued with the business identifier only', async () => {
      const id = await stallClaim();
      const before = {
        claim: await H.rowOf(id),
        message: await H.messageOf(id),
      };
      await H.stalled.addNote(
        A.tenant,
        H.USER,
        'CLAIM',
        id,
        'called the payer, they will answer tomorrow',
      );
      expect(H.auditStub.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'nphies.stalled.note',
          entityId: id,
        }),
      );
      expect(JSON.stringify(H.auditStub.record.mock.calls)).not.toContain(
        'called the payer',
      );
      expect({
        claim: await H.rowOf(id),
        message: await H.messageOf(id),
      }).toEqual(before);
      expect(
        await H.reason(H.stalled.addNote(B.tenant, H.USER, 'CLAIM', id, 'x')),
      ).toBe('NPHIES_CLAIM_NOT_FOUND');
      const r = await H.stalled.focusedPoll(A.tenant, H.USER, 'CLAIM', id);
      expect(r.queued).toBe(true);
      const job = (
        await H.ds.query(
          `SELECT payload FROM outbox_jobs WHERE payload->>'tenantId' = $1 AND payload ? 'focusValue' ORDER BY created_at DESC LIMIT 1`,
          [A.tenant],
        )
      )[0];
      expect(job.payload).toMatchObject({
        focusSystem: (await H.rowOf(id)).identifier_system,
        focusValue: (await H.rowOf(id)).identifier_value,
      });
      expect((await H.rowOf(id)).status).toBe('STALLED');
    });

    it('a STALLED prior authorization leaves STALLED through a FOCUSED POLL whose answer is parsed by content', async () => {
      const { authorization } = await H.authorizations.create(
        A.tenant,
        H.USER,
        {
          customerId: A.customer,
          coverageId: A.coverage,
          claimType: 'PROFESSIONAL',
          serviceDate: '2027-01-05',
          items: [{ codeId: A.codeId, quantity: 1, unitPrice: 100 }],
        },
        randomUUID(),
      );
      await H.authorizations.submit(A.tenant, H.USER, authorization.id);
      const row = (
        await H.ds.query(`SELECT * FROM nphies_authorizations WHERE id = $1`, [
          authorization.id,
        ])
      )[0];
      H.gateway.script(
        'priorauth-request',
        { kind: 'NO_RESPONSE' },
        { kind: 'NO_RESPONSE' },
        { kind: 'NO_RESPONSE' },
        { kind: 'NO_RESPONSE' },
      );
      for (let i = 0; i < 4; i++) {
        await H.ds.query(
          `UPDATE nphies_messages SET next_attempt_at = now() - interval '1 minute' WHERE id = $1 AND state = 'OUTCOME_UNKNOWN'`,
          [row.outbound_message_id],
        );
        await H.transmit.transmit(A.tenant, row.outbound_message_id);
      }
      await H.ledger.markStalled(
        A.tenant,
        row.outbound_message_id,
        'RECOVERY_STEPS_EXHAUSTED',
      );
      await H.authorizations.applyOutcomeForMessage(
        A.tenant,
        row.outbound_message_id,
      );
      expect(
        (await H.authorizations.get(A.tenant, authorization.id)).status,
      ).toBe('STALLED');
      expect(
        (await H.stalled.list(A.tenant)).map((s) => s.aboutType),
      ).toContain('AUTHORIZATION');
      const requestHeader = (
        await H.ds.query(
          `SELECT message_header_id FROM nphies_messages WHERE id = $1`,
          [row.outbound_message_id],
        )
      )[0].message_header_id;
      H.gateway.script('poll-request', {
        kind: 'BODY',
        body: (h: string) =>
          pollResponseBundle(h, [
            innerOf(
              claimResponseBundle(requestHeader, {
                outcome: 'complete',
                decision: 'SYNTH-APPROVED',
                preAuthRef: 'PAREF-STALL',
                itemSequences: [1],
                seed: 'pa-focused',
              }),
            ),
          ]),
      });
      const report = await H.polls.run(A.tenant, A.profile, 'MANUAL', {
        focus: { system: row.identifier_system, value: row.identifier_value },
      });
      expect(report).toMatchObject({
        result: 'OK',
        messagesReceived: 1,
        applied: 1,
      });
      expect(
        await H.authorizations.get(A.tenant, authorization.id),
      ).toMatchObject({ status: 'ADJUDICATED' });
      const sent = H.gateway.received.filter((r) => r.event === 'poll-request');
      const task = JSON.parse(sent[sent.length - 1].body.toString('utf8'))
        .entry[1].resource;
      expect(task.focus.identifier.value).toBe(row.identifier_value);
    });
  });
});
