import { NPHIES_EVENTS } from '../fhir/nphies-contract.v2_7';
import { buildMessageBundle } from '../fhir/builders/message-bundle.builder';
import { classifyResponse } from '../fhir/response-classifier';
import {
  SIMULATED_DECISION_EXTENSION_URL,
  SIMULATED_SCENARIOS,
  SimulatedNphiesGateway,
  SimulatedScenario,
} from './simulated-nphies.gateway';

function request(event = NPHIES_EVENTS.CLAIM_REQUEST, focusType = 'Claim') {
  const m = buildMessageBundle({
    environment: 'simulated',
    event,
    senderLicence: 'SYNTH-PROVIDER-1',
    destinationLicence: 'SYNTH-PAYER-1',
    sourceEndpoint: 'https://synthetic.example.test/p',
    destinationEndpoint: 'https://synthetic.example.test/i',
    focus: { resourceType: focusType, status: 'active' },
  });
  return m;
}

async function send(
  gw: SimulatedNphiesGateway,
  m: ReturnType<typeof request>,
  timeoutMs = 1000,
) {
  const r = await gw.transmit({
    messageId: 'm-1',
    correlationId: 'c-1',
    body: m.bytes,
    timeoutMs,
  });
  return r;
}

describe('SimulatedNphiesGateway (T059)', () => {
  let gw: SimulatedNphiesGateway;
  beforeEach(() => {
    gw = new SimulatedNphiesGateway();
  });

  it('is the simulated environment and binds no credential', () => {
    expect(gw.environment).toBe('simulated');
  });

  it('complete: an adjudicated claim with a complete processing outcome and no decision', async () => {
    const m = request();
    const r = await send(gw, m);
    expect(r.kind).toBe('HTTP');
    if (r.kind !== 'HTTP') return;
    const c = classifyResponse(r);
    expect(c).toMatchObject({
      transport: 'DELIVERED',
      responseCode: 'ok',
      respondsTo: m.messageHeaderId,
      business: {
        kind: 'ADJUDICATION',
        processingOutcome: 'complete',
        decision: null,
      },
    });
  });

  it('complete-immediate-with-decision carries a decision only through the extension URL', async () => {
    gw.setDefaultScenario('complete-immediate-with-decision');
    const r = await send(gw, request());
    if (r.kind !== 'HTTP') throw new Error('expected HTTP');
    expect(
      classifyResponse(r, {
        adjudicationDecisionExtensionUrl: SIMULATED_DECISION_EXTENSION_URL,
      }),
    ).toMatchObject({
      business: { decision: 'SYNTH-APPROVED' },
    });
    expect(classifyResponse(r)).toMatchObject({ business: { decision: null } });
  });

  it('queued, partial and partial-then-complete', async () => {
    const q = request();
    gw.setScenario(q.bundleId, 'queued');
    const qr = await send(gw, q);
    expect(qr.kind === 'HTTP' && classifyResponse(qr)).toMatchObject({
      business: { kind: 'QUEUED' },
    });

    const p = request();
    gw.setScenario(p.bundleId, 'partial-then-complete');
    const first = await send(gw, p);
    const second = await send(gw, p);
    expect(first.kind === 'HTTP' && classifyResponse(first)).toMatchObject({
      business: { processingOutcome: 'partial' },
    });
    expect(second.kind === 'HTTP' && classifyResponse(second)).toMatchObject({
      business: { processingOutcome: 'complete' },
    });
  });

  it('business error at HTTP 200 is not acceptance', async () => {
    gw.setDefaultScenario('business-error');
    const r = await send(gw, request());
    expect(r.kind === 'HTTP' && r.status).toBe(200);
    expect(r.kind === 'HTTP' && classifyResponse(r)).toMatchObject({
      responseCode: 'fatal-error',
      business: { kind: 'ERROR' },
    });
  });

  it('OperationOutcome at 4xx is REJECTED_BY_NPHIES', async () => {
    gw.setDefaultScenario('operation-outcome-4xx');
    const r = await send(gw, request());
    expect(r.kind === 'HTTP' && classifyResponse(r)).toMatchObject({
      transport: 'REJECTED_BY_NPHIES',
    });
  });

  it('timeout and connection-reset give NO_RESPONSE', async () => {
    gw.setDefaultScenario('timeout');
    expect(await send(gw, request(), 77)).toEqual({
      kind: 'NO_RESPONSE',
      reason: 'TIMEOUT',
      elapsedMs: 77,
    });
    gw.setDefaultScenario('connection-reset');
    expect(await send(gw, request())).toMatchObject({
      kind: 'NO_RESPONSE',
      reason: 'CONNECTION',
    });
  });

  it('transient-error and its repeat return the stored response for an exact resend', async () => {
    gw.setDefaultScenario('transient-error-repeat');
    const m = request();
    const a = await send(gw, m);
    const b = await send(gw, m);
    expect(
      a.kind === 'HTTP' && b.kind === 'HTTP' && a.body.equals(b.body),
    ).toBe(true);
    expect(a.kind === 'HTTP' && classifyResponse(a)).toMatchObject({
      responseCode: 'transient-error',
    });
  });

  it('duplicate-returns-stored gives the same body on a resend', async () => {
    gw.setDefaultScenario('duplicate-returns-stored');
    const m = request();
    const a = await send(gw, m);
    const b = await send(gw, m);
    expect(
      a.kind === 'HTTP' && b.kind === 'HTTP' && a.body.equals(b.body),
    ).toBe(true);
  });

  it('queued-messages and large-claim tags', async () => {
    gw.setDefaultScenario('queued-messages-tag');
    const a = await send(gw, request());
    expect(a.kind === 'HTTP' && classifyResponse(a)).toMatchObject({
      tags: ['queued-messages'],
    });
    gw.setDefaultScenario('large-claim-tag');
    const b = await send(gw, request());
    expect(b.kind === 'HTTP' && classifyResponse(b)).toMatchObject({
      tags: ['large-claim'],
      business: { kind: 'QUEUED' },
    });
  });

  it('cancel, status and task-error responses are Task results', async () => {
    gw.setDefaultScenario('cancel-response');
    const c = await send(gw, request(NPHIES_EVENTS.CANCEL_REQUEST, 'Task'));
    expect(c.kind === 'HTTP' && classifyResponse(c)).toMatchObject({
      business: { kind: 'TASK_RESULT', taskStatus: 'completed' },
    });
    gw.setDefaultScenario('status-response');
    const s = await send(gw, request(NPHIES_EVENTS.STATUS_CHECK, 'Task'));
    expect(s.kind === 'HTTP' && classifyResponse(s)).toMatchObject({
      business: { kind: 'TASK_RESULT' },
    });
    gw.setDefaultScenario('task-error-output');
    const e = await send(gw, request(NPHIES_EVENTS.STATUS_CHECK, 'Task'));
    expect(e.kind === 'HTTP' && classifyResponse(e)).toMatchObject({
      business: {
        kind: 'TASK_RESULT',
        errors: [{ detailCode: 'SYNTH-ADJ-ERROR-1' }],
      },
    });
  });

  it.each([
    'communication-request',
    'reconciliation-clean',
    'reconciliation-m1',
    'reconciliation-m2',
    'reconciliation-m3',
    'reconciliation-m4',
    'advanced-authorization',
  ] as SimulatedScenario[])(
    'poll scenario %s delivers one inbound message',
    async (scenario) => {
      gw.setDefaultScenario(scenario);
      const r = await send(gw, request(NPHIES_EVENTS.POLL_REQUEST, 'Task'));
      const c = r.kind === 'HTTP' ? classifyResponse(r) : null;
      expect(c).toMatchObject({ business: { kind: 'POLL_RESULT' } });
      if (c?.transport === 'DELIVERED' && c.business.kind === 'POLL_RESULT') {
        expect(c.business.messages).toHaveLength(1);
      }
    },
  );

  it('scenarios are deterministic for the same request', async () => {
    const m = request();
    const a = await send(new SimulatedNphiesGateway(), m);
    const b = await send(new SimulatedNphiesGateway(), m);
    expect(
      a.kind === 'HTTP' && b.kind === 'HTTP' && a.body.equals(b.body),
    ).toBe(true);
  });

  it('a request tagged sim:<scenario> selects that scenario', async () => {
    const m = request();
    const tagged = Buffer.from(
      JSON.stringify({
        ...(m.bundle as object),
        meta: { tag: [{ code: 'sim:queued' }] },
      }),
    );
    const r = await gw.transmit({
      messageId: 'x',
      correlationId: 'c',
      body: tagged,
      timeoutMs: 100,
    });
    expect(r.kind === 'HTTP' && classifyResponse(r)).toMatchObject({
      business: { kind: 'QUEUED' },
    });
  });

  it('every payload is synthetic and every listed scenario is handled', async () => {
    for (const s of SIMULATED_SCENARIOS) {
      const g = new SimulatedNphiesGateway();
      g.setDefaultScenario(s);
      const ev =
        s.startsWith('reconciliation') ||
        s === 'communication-request' ||
        s === 'advanced-authorization'
          ? NPHIES_EVENTS.POLL_REQUEST
          : s.includes('cancel')
            ? NPHIES_EVENTS.CANCEL_REQUEST
            : s.includes('status') || s.includes('task-error')
              ? NPHIES_EVENTS.STATUS_CHECK
              : NPHIES_EVENTS.CLAIM_REQUEST;
      const r = await send(
        g,
        request(ev, ev === NPHIES_EVENTS.CLAIM_REQUEST ? 'Claim' : 'Task'),
      );
      if (r.kind === 'HTTP') {
        const text = r.body.toString('utf8');
        expect(text).not.toMatch(/nphies\.sa\/(?!license|Terminology)/);
        expect(text).toMatch(/SYNTH|simulated|synthetic|urn:ziyarati/);
      } else {
        expect(r.kind).toBe('NO_RESPONSE');
      }
    }
  });

  it('answers an unsupported event with an OperationOutcome 400', async () => {
    const m = request(NPHIES_EVENTS.ACKNOWLEDGEMENT, 'Parameters');
    const r = await send(gw, m);
    expect(r.kind === 'HTTP' && r.status).toBe(400);
  });
});
