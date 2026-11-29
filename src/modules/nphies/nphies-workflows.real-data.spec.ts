/**
 * NPHIES spec 020, task T165 (TXN-CHK037, FIN-CHK027; R-19): the cross-workflow worker matrix. For each workflow
 * (eligibility, prior authorization, claim, status check, communication, reconciliation, notice) it covers complete,
 * queued-then-polled, partial, error, timeout, duplicate and unmatched. EVERY cell is either a real assertion against REAL
 * Postgres and the SIMULATOR, or marked N/A with the reason it cannot occur. Synthetic data only.
 */
import { randomUUID } from 'node:crypto';

import { claimResponseBundle } from './test-support/authorization-fixtures';
import { ClaimHarness, ClaimWorld } from './test-support/claim-harness';
import {
  communicationRequestBundle,
  genericInboundBundle,
  innerOf,
  pollResponseBundle,
  reconciliationBundle,
} from './test-support/reconciliation-fixtures';

type Cell = { run: () => Promise<void> } | { na: string };
const CASES = [
  'complete',
  'queued-then-polled',
  'partial',
  'error',
  'timeout',
  'duplicate',
  'unmatched',
] as const;
type CaseName = (typeof CASES)[number];

const OPERATION_OUTCOME_400 = () =>
  Buffer.from(
    JSON.stringify({
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'error',
          code: 'invalid',
          details: { coding: [{ code: 'SYNTH-INVALID' }] },
        },
      ],
    }),
  );

describe('NPHIES cross-workflow matrix (T165)', () => {
  const H = new ClaimHarness();
  let A: ClaimWorld;
  let n = 0;

  // ---- helpers ------------------------------------------------------------------------------------------------------
  const claimBody = (
    o: Omit<Parameters<typeof claimResponseBundle>[1], 'forClaim'>,
  ) => ({
    kind: 'BODY' as const,
    body: (h: string) => claimResponseBundle(h, { ...o, forClaim: true }),
  });
  const paBody = (o: Parameters<typeof claimResponseBundle>[1]) => ({
    kind: 'BODY' as const,
    body: (h: string) => claimResponseBundle(h, o),
  });
  const bad = {
    kind: 'BODY' as const,
    status: 400,
    body: OPERATION_OUTCOME_400,
  };
  const timeouts = (k: number) =>
    Array.from({ length: k }, () => ({ kind: 'NO_RESPONSE' as const }));

  const mkClaim = async () => {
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
    await H.claims.submit(A.tenant, H.USER, claim.id);
    const row = await H.rowOf(claim.id);
    const message = await H.messageOf(claim.id);
    return {
      id: claim.id as string,
      messageId: message.id as string,
      header: message.message_header_id as string,
      ident: {
        system: row.identifier_system as string,
        value: row.identifier_value as string,
      },
    };
  };
  const mkPa = async () => {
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
    const message = (
      await H.ds.query(`SELECT * FROM nphies_messages WHERE id = $1`, [
        row.outbound_message_id,
      ])
    )[0];
    return {
      id: authorization.id as string,
      messageId: message.id as string,
      header: message.message_header_id as string,
      ident: {
        system: row.identifier_system as string,
        value: row.identifier_value as string,
      },
    };
  };
  const claimStatus = async (id: string) =>
    (await H.claims.get(A.tenant, id)).status;
  const paStatus = async (id: string) =>
    (await H.authorizations.get(A.tenant, id)).status;
  const polled = (inner: Buffer[]) => ({
    kind: 'BODY' as const,
    body: (h: string) => pollResponseBundle(h, inner.map(innerOf)),
  });
  const bodiesOf = (event: string) =>
    H.gateway.received.filter((r) => r.event === event).map((r) => r.body);
  const allEqual = (bs: Buffer[]) =>
    bs.length >= 2 && bs.every((b) => b.equals(bs[0]));
  const quarantined = async (like: string) =>
    Number(
      (
        await H.ds.query(
          `SELECT count(*)::int AS n FROM nphies_quarantine WHERE "tenantId" = $1 AND sanitized_summary LIKE $2`,
          [A.tenant, like],
        )
      )[0].n,
    );

  /** The request/response workflows (prior authorization and claim) share every cell; only the plumbing differs. */
  const adjudicating = (kind: 'PA' | 'CLAIM'): Record<CaseName, Cell> => {
    const mk = kind === 'PA' ? mkPa : mkClaim;
    const ev = kind === 'PA' ? 'priorauth-request' : 'claim-request';
    const body = kind === 'PA' ? paBody : claimBody;
    const status = kind === 'PA' ? paStatus : claimStatus;
    const drive = async (s: { messageId: string }) =>
      H.driveMessage(A.tenant, s.messageId);
    return {
      complete: {
        run: async () => {
          const s = await mk();
          H.gateway.script(
            ev,
            body({
              outcome: 'complete',
              decision: 'SYNTH-APPROVED',
              itemSequences: [1],
              ...(kind === 'PA' ? { preAuthRef: `PA-${++n}` } : {}),
            }),
          );
          await drive(s);
          expect(await status(s.id)).toBe('ADJUDICATED');
        },
      },
      'queued-then-polled': {
        run: async () => {
          const s = await mk();
          H.gateway.script(ev, body({ outcome: 'queued', itemSequences: [1] }));
          await drive(s);
          expect(await status(s.id)).toBe('PENDING_AT_PAYER');
          const answer = claimResponseBundle(s.header, {
            outcome: 'complete',
            decision: 'SYNTH-APPROVED',
            itemSequences: [1],
            seed: `poll${++n}`,
            ...(kind === 'CLAIM'
              ? { forClaim: true }
              : { preAuthRef: `PAP-${n}` }),
          });
          H.gateway.script('poll-request', polled([answer]));
          expect(
            (await H.polls.run(A.tenant, A.profile, 'MANUAL')).applied,
          ).toBe(1);
          expect(await status(s.id)).toBe('ADJUDICATED');
        },
      },
      partial: {
        run: async () => {
          const s = await mk();
          H.gateway.script(
            ev,
            body({ outcome: 'partial', itemSequences: [1] }),
          );
          await drive(s);
          expect(await status(s.id)).toBe('PARTIALLY_PROCESSED');
          expect(
            (
              await H.ds.query(
                `SELECT adjudication_decision FROM nphies_adjudications WHERE subject_id = $1`,
                [s.id],
              )
            )[0].adjudication_decision,
          ).toBeNull();
        },
      },
      error: {
        run: async () => {
          const s = await mk();
          H.gateway.script(ev, bad);
          await drive(s);
          expect(await status(s.id)).toBe('ERROR');
        },
      },
      timeout: {
        run: async () => {
          const s = await mk();
          H.gateway.script(ev, ...timeouts(2));
          await drive(s);
          await drive(s);
          expect(await status(s.id)).toBe('OUTCOME_UNKNOWN');
          expect(allEqual(bodiesOf(ev).slice(-2))).toBe(true);
        },
      },
      duplicate: {
        run: async () => {
          const s = await mk();
          const before = Number(
            (
              await H.ds.query(
                `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND event_code = $2`,
                [A.tenant, ev],
              )
            )[0].n,
          );
          if (kind === 'CLAIM') await H.claims.submit(A.tenant, H.USER, s.id);
          else await H.authorizations.submit(A.tenant, H.USER, s.id);
          expect(
            Number(
              (
                await H.ds.query(
                  `SELECT count(*)::int AS n FROM nphies_messages WHERE "tenantId" = $1 AND event_code = $2`,
                  [A.tenant, ev],
                )
              )[0].n,
            ),
          ).toBe(before);
        },
      },
      unmatched: {
        run: async () => {
          const before = await quarantined('RESPONSE_NOT_MATCHED');
          const stray = claimResponseBundle(randomUUID(), {
            outcome: 'complete',
            decision: 'SYNTH-APPROVED',
            itemSequences: [1],
            seed: `stray${++n}`,
            forClaim: kind === 'CLAIM',
          });
          H.gateway.script('poll-request', polled([stray]));
          const r = await H.polls.run(A.tenant, A.profile, 'MANUAL');
          expect(r.quarantined).toBe(1);
          expect(await quarantined('RESPONSE_NOT_MATCHED')).toBe(before + 1);
        },
      },
    };
  };

  const eligibility = (): Record<CaseName, Cell> => {
    const start = (key: string) =>
      H.eligibility.start(
        A.tenant,
        H.USER,
        {
          customerId: A.customer,
          coverageId: A.coverage,
          purpose: 'validation',
        } as never,
        key,
      );
    const messageOf = async (id: string) =>
      (
        await H.ds.query(
          `SELECT outbound_message_id FROM nphies_eligibility_checks WHERE id = $1`,
          [id],
        )
      )[0].outbound_message_id as string;
    return {
      complete: {
        run: async () => {
          const { check } = await start(randomUUID());
          await H.driveMessage(A.tenant, await messageOf(check.id));
          expect((await H.eligibility.get(A.tenant, check.id)).status).toBe(
            'COMPLETE',
          );
        },
      },
      'queued-then-polled': {
        na: 'an eligibility answer is synchronous: V2.7 has no queued or polled eligibility response',
      },
      partial: {
        na: 'an eligibility response has no partial processing outcome',
      },
      error: {
        run: async () => {
          const { check } = await start(randomUUID());
          H.gateway.script('eligibility-request', bad);
          await H.driveMessage(A.tenant, await messageOf(check.id));
          expect((await H.eligibility.get(A.tenant, check.id)).status).toBe(
            'ERROR',
          );
        },
      },
      timeout: {
        run: async () => {
          const { check } = await start(randomUUID());
          H.gateway.script('eligibility-request', ...timeouts(2));
          const m = await messageOf(check.id);
          await H.driveMessage(A.tenant, m);
          await H.driveMessage(A.tenant, m);
          expect((await H.eligibility.get(A.tenant, check.id)).status).toBe(
            'OUTCOME_UNKNOWN',
          );
          expect(allEqual(bodiesOf('eligibility-request').slice(-2))).toBe(
            true,
          );
        },
      },
      duplicate: {
        run: async () => {
          const key = randomUUID();
          const first = await start(key);
          const again = await start(key);
          expect(again.created).toBe(false);
          expect(again.check.id).toBe(first.check.id);
        },
      },
      unmatched: {
        na: 'no inbound message exists for eligibility: nothing can arrive unmatched',
      },
    };
  };

  const statusCheck = (): Record<CaseName, Cell> => {
    const prime = async () => {
      const s = await mkClaim();
      H.gateway.script('claim-request', ...timeouts(4));
      for (let i = 0; i < 4; i++) await H.driveMessage(A.tenant, s.messageId);
      await H.ledger.markStalled(
        A.tenant,
        s.messageId,
        'RECOVERY_STEPS_EXHAUSTED',
      );
      await H.claims.applyOutcomeForMessage(A.tenant, s.messageId);
      await H.claims.statusCheck(A.tenant, H.USER, s.id);
      const m = (
        await H.ds.query(
          `SELECT id, message_header_id FROM nphies_messages WHERE "tenantId" = $1 AND event_code = 'status-check' ORDER BY created_at DESC LIMIT 1`,
          [A.tenant],
        )
      )[0];
      return {
        ...s,
        statusMessageId: m.id as string,
        statusHeader: m.message_header_id as string,
      };
    };
    return {
      complete: {
        run: async () => {
          const s = await prime();
          H.gateway.script(
            'status-check',
            claimBody({
              outcome: 'complete',
              decision: 'SYNTH-APPROVED',
              itemSequences: [1],
              seed: `sc${++n}`,
            }),
          );
          await H.driveMessage(A.tenant, s.statusMessageId);
          expect(await claimStatus(s.id)).toBe('ADJUDICATED');
        },
      },
      'queued-then-polled': {
        run: async () => {
          const s = await prime();
          H.gateway.script(
            'status-check',
            claimBody({
              outcome: 'queued',
              itemSequences: [1],
              seed: `sq${++n}`,
            }),
          );
          await H.driveMessage(A.tenant, s.statusMessageId);
          expect(await claimStatus(s.id)).toBe('PENDING_AT_PAYER');
          const answer = claimResponseBundle(s.header, {
            outcome: 'complete',
            decision: 'SYNTH-APPROVED',
            itemSequences: [1],
            seed: `sp${++n}`,
            forClaim: true,
          });
          H.gateway.script('poll-request', polled([answer]));
          await H.polls.run(A.tenant, A.profile, 'MANUAL');
          expect(await claimStatus(s.id)).toBe('ADJUDICATED');
        },
      },
      partial: {
        run: async () => {
          const s = await prime();
          H.gateway.script(
            'status-check',
            claimBody({
              outcome: 'partial',
              itemSequences: [1],
              seed: `spp${++n}`,
            }),
          );
          await H.driveMessage(A.tenant, s.statusMessageId);
          expect(await claimStatus(s.id)).toBe('PARTIALLY_PROCESSED');
        },
      },
      error: {
        run: async () => {
          const s = await prime();
          H.gateway.script('status-check', bad);
          await H.driveMessage(A.tenant, s.statusMessageId);
          expect(await claimStatus(s.id)).toBe('STALLED');
        },
      },
      timeout: {
        run: async () => {
          const s = await prime();
          H.gateway.script('status-check', ...timeouts(2));
          await H.driveMessage(A.tenant, s.statusMessageId);
          await H.driveMessage(A.tenant, s.statusMessageId);
          expect(allEqual(bodiesOf('status-check').slice(-2))).toBe(true);
          expect(bodiesOf('poll-request')).toHaveLength(0); // a status check is never polled
          expect(await claimStatus(s.id)).toBe('STALLED');
        },
      },
      duplicate: {
        run: async () => {
          const s = await prime();
          expect(
            await H.reason(H.claims.statusCheck(A.tenant, H.USER, s.id)),
          ).toBe('NPHIES_CLAIM_STATE');
        },
      },
      unmatched: {
        run: async () => {
          const before = await quarantined('UNSUPPORTED_POLLED_TYPE:%');
          const m = genericInboundBundle({
            seed: `st-${randomUUID()}`,
            event: {
              value: 'status-response',
              section: 'x',
              status: 'UNRESOLVED',
            } as never,
            focusType: 'Task',
          });
          H.gateway.script('poll-request', polled([m.bytes]));
          const r = await H.polls.run(A.tenant, A.profile, 'MANUAL');
          expect(r.quarantined).toBe(1);
          expect(await quarantined('UNSUPPORTED_POLLED_TYPE:%')).toBe(
            before + 1,
          );
        },
      },
    };
  };

  const communication = (): Record<CaseName, Cell> => {
    const adjudicated = async () => {
      const s = await mkClaim();
      H.gateway.script(
        'claim-request',
        claimBody({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
        }),
      );
      await H.driveMessage(A.tenant, s.messageId);
      return s;
    };
    const send = async (s: { id: string }, key = randomUUID()) =>
      H.communications.respond(
        A.tenant,
        H.USER,
        { aboutType: 'CLAIM', aboutId: s.id, text: 'info' },
        key,
      );
    return {
      complete: {
        run: async () => {
          const s = await adjudicated();
          const { communication: c } = await send(s);
          await H.driveMessage(A.tenant, c.outboundMessageId as string);
          expect((await H.communications.get(A.tenant, c.id)).status).toBe(
            'CLOSED',
          );
          expect(await claimStatus(s.id)).toBe('ADJUDICATED');
        },
      },
      'queued-then-polled': {
        na: 'a Communication is answered by a transport acknowledgement only: there is no queued or polled outcome',
      },
      partial: { na: 'a Communication acknowledgement has no partial state' },
      error: {
        run: async () => {
          const s = await adjudicated();
          const { communication: c } = await send(s);
          H.gateway.script('communication', bad);
          await H.driveMessage(A.tenant, c.outboundMessageId as string);
          expect((await H.communications.get(A.tenant, c.id)).status).toBe(
            'OPEN',
          );
        },
      },
      timeout: {
        run: async () => {
          const s = await adjudicated();
          const { communication: c } = await send(s);
          H.gateway.script('communication', ...timeouts(2));
          await H.driveMessage(A.tenant, c.outboundMessageId as string);
          await H.driveMessage(A.tenant, c.outboundMessageId as string);
          expect(allEqual(bodiesOf('communication').slice(-2))).toBe(true);
          expect((await H.communications.get(A.tenant, c.id)).status).toBe(
            'OPEN',
          );
        },
      },
      duplicate: {
        run: async () => {
          const s = await adjudicated();
          const key = randomUUID();
          const first = await send(s, key);
          const again = await send(s, key);
          expect(again.created).toBe(false);
          expect(again.communication.id).toBe(first.communication.id);
        },
      },
      unmatched: {
        run: async () => {
          const before = await quarantined('COMMUNICATION_REQUEST_NOT_MATCHED');
          const m = communicationRequestBundle({
            seed: `um-${randomUUID()}`,
            about: { system: 'urn:x', value: 'NO-SUCH' },
          });
          H.gateway.script('poll-request', polled([m.bytes]));
          const r = await H.polls.run(A.tenant, A.profile, 'MANUAL');
          expect(r.quarantined).toBe(1);
          expect(await quarantined('COMMUNICATION_REQUEST_NOT_MATCHED')).toBe(
            before + 1,
          );
        },
      },
    };
  };

  const reconciliation = (): Record<CaseName, Cell> => {
    const adjudicated = async (items = 1) => {
      const appt = await H.appointment(A, items);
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
      await H.claims.submit(A.tenant, H.USER, claim.id);
      H.gateway.script(
        'claim-request',
        claimBody({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: Array.from({ length: items }, (_, i) => i + 1),
        }),
      );
      await H.driveMessage(A.tenant, (await H.messageOf(claim.id)).id);
      const row = await H.rowOf(claim.id);
      return {
        id: claim.id as string,
        ident: {
          system: row.identifier_system as string,
          value: row.identifier_value as string,
        },
      };
    };
    const advice = (
      c: { ident: { system: string; value: string } },
      amount: number,
      o: { id?: string | null; seed?: string } = {},
    ) =>
      reconciliationBundle({
        seed: o.seed ?? `mx-${randomUUID()}`,
        amount,
        details: [{ claimIdentifier: c.ident, amount }],
        paymentIdentifier: o.id,
        payerLicence: A.payerLicence,
      });
    const apply = (b: { bytes: Buffer }) =>
      H.reconciliations.applyInbound(
        A.tenant,
        A.profile,
        'simulated',
        b.bytes,
      ) as Promise<{
        result: string;
        status?: string;
        reconciliationId?: string;
      }>;
    return {
      complete: {
        run: async () => {
          const c = await adjudicated();
          expect(await apply(advice(c, 80))).toMatchObject({
            result: 'APPLIED',
            status: 'ALLOCATED',
          });
        },
      },
      'queued-then-polled': {
        run: async () => {
          const c = await adjudicated();
          H.gateway.script('poll-request', polled([advice(c, 80).bytes]));
          expect(
            (await H.polls.run(A.tenant, A.profile, 'MANUAL')).applied,
          ).toBe(1);
          expect((await H.rowOf(c.id)).status).toBe('PAYMENT_ADVISED');
        },
      },
      partial: {
        run: async () => {
          const c = await adjudicated(2);
          const r = await apply(advice(c, 80));
          await H.reconciliations.confirmReceipt(
            A.tenant,
            H.USER,
            r.reconciliationId as string,
            { receivedAmount: 80 },
          );
          expect((await H.rowOf(c.id)).status).toBe('PARTIALLY_SETTLED');
        },
      },
      error: {
        run: async () => {
          const c = await adjudicated();
          expect(await apply(advice(c, 90))).toMatchObject({
            result: 'APPLIED',
            status: 'MISMATCH',
          });
        },
      },
      timeout: {
        na: 'an advice is inbound only: the clinic sends nothing that could time out',
      },
      duplicate: {
        run: async () => {
          const c = await adjudicated();
          const b = advice(c, 80, { id: `PAYMX-${randomUUID()}` });
          expect(await apply(b)).toMatchObject({ result: 'APPLIED' });
          expect(await apply(b)).toMatchObject({ result: 'DUPLICATE' });
        },
      },
      unmatched: {
        run: async () => {
          const c = await adjudicated();
          expect(
            await apply(
              advice(
                { ident: { system: c.ident.system, value: 'NOBODY' } },
                10,
              ),
            ),
          ).toMatchObject({ result: 'QUARANTINED' });
        },
      },
    };
  };

  const notice = (): Record<CaseName, Cell> => {
    const confirmed = async () => {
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
      await H.claims.submit(A.tenant, H.USER, claim.id);
      H.gateway.script(
        'claim-request',
        claimBody({
          outcome: 'complete',
          decision: 'SYNTH-APPROVED',
          itemSequences: [1],
        }),
      );
      await H.driveMessage(A.tenant, (await H.messageOf(claim.id)).id);
      const row = await H.rowOf(claim.id);
      const b = reconciliationBundle({
        seed: `nt-${randomUUID()}`,
        amount: 80,
        details: [
          {
            claimIdentifier: {
              system: row.identifier_system,
              value: row.identifier_value,
            },
            amount: 80,
          },
        ],
        payerLicence: A.payerLicence,
      });
      const r = (await H.reconciliations.applyInbound(
        A.tenant,
        A.profile,
        'simulated',
        b.bytes,
      )) as { reconciliationId: string };
      await H.reconciliations.confirmReceipt(
        A.tenant,
        H.USER,
        r.reconciliationId,
        { receivedAmount: 80 },
      );
      return r.reconciliationId;
    };
    const recStatus = async (id: string) =>
      (
        await H.ds.query(
          `SELECT status FROM nphies_payment_reconciliations WHERE id = $1`,
          [id],
        )
      )[0].status as string;
    return {
      complete: {
        run: async () => {
          const id = await confirmed();
          const nt = await H.notices.send(A.tenant, H.USER, id);
          await H.driveMessage(A.tenant, nt.outboundMessageId as string);
          expect(await recStatus(id)).toBe('NOTICE_ACKNOWLEDGED');
        },
      },
      'queued-then-polled': {
        na: 'a PaymentNotice is answered by a transport acknowledgement only: there is no queued or polled outcome',
      },
      partial: { na: 'a PaymentNotice acknowledgement has no partial state' },
      error: {
        run: async () => {
          const id = await confirmed();
          const nt = await H.notices.send(A.tenant, H.USER, id);
          H.gateway.script('payment-notice', bad);
          await H.driveMessage(A.tenant, nt.outboundMessageId as string);
          expect((await H.notices.byReconciliation(A.tenant, id))?.status).toBe(
            'ERROR',
          );
          expect(await recStatus(id)).toBe('NOTICE_SENT');
        },
      },
      timeout: {
        run: async () => {
          const id = await confirmed();
          const nt = await H.notices.send(A.tenant, H.USER, id);
          H.gateway.script('payment-notice', ...timeouts(2));
          await H.driveMessage(A.tenant, nt.outboundMessageId as string);
          await H.driveMessage(A.tenant, nt.outboundMessageId as string);
          expect(allEqual(bodiesOf('payment-notice').slice(-2))).toBe(true);
          expect(await recStatus(id)).toBe('NOTICE_SENT');
        },
      },
      duplicate: {
        run: async () => {
          const id = await confirmed();
          const first = await H.notices.send(A.tenant, H.USER, id);
          expect((await H.notices.send(A.tenant, H.USER, id)).id).toBe(
            first.id,
          );
        },
      },
      unmatched: {
        na: 'a notice is outbound only; its acknowledgement is matched by the response of its own message, never by a payload identifier',
      },
    };
  };

  const MATRIX: Record<string, () => Record<CaseName, Cell>> = {
    eligibility,
    'prior authorization': () => adjudicating('PA'),
    claim: () => adjudicating('CLAIM'),
    'status check': statusCheck,
    communication,
    reconciliation,
    notice,
  };

  beforeAll(async () => {
    await H.start();
    A = await H.mkWorld('mx', 'SYNTH-IDENTITY-9100000001');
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

  for (const [workflow, build] of Object.entries(MATRIX)) {
    describe(workflow, () => {
      for (const c of CASES) {
        it(`${c}`, async () => {
          const cell = build()[c];
          if ('na' in cell) {
            // N/A is allowed only with a stated reason
            expect(cell.na.length).toBeGreaterThan(20);
            return;
          }
          await cell.run();
        });
      }
    });
  }

  it('every workflow has a cell for every case, and no case is silently skipped', () => {
    for (const [, build] of Object.entries(MATRIX)) {
      const row = build();
      expect(Object.keys(row).sort()).toEqual([...CASES].sort());
    }
  });
});
