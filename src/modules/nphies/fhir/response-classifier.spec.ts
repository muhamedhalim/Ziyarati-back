import { classifyResponse } from './response-classifier';

const ASKED = '11111111-1111-4111-8111-111111111111';

function bundle(
  event: string,
  resources: any[],
  response: any = { identifier: ASKED, code: 'ok' },
  meta?: any,
) {
  return Buffer.from(
    JSON.stringify({
      resourceType: 'Bundle',
      type: 'message',
      ...(meta ? { meta } : {}),
      entry: [
        {
          resource: {
            resourceType: 'MessageHeader',
            eventCoding: { code: event },
            response,
          },
        },
        ...resources.map((resource) => ({ resource })),
      ],
    }),
  );
}
const http = (status: number, body: Buffer) => ({
  kind: 'HTTP' as const,
  status,
  body,
});

describe('response classifier (R-07, R-27)', () => {
  it('no response stays NO_RESPONSE', () => {
    expect(classifyResponse({ kind: 'NO_RESPONSE' })).toEqual({
      transport: 'NO_RESPONSE',
    });
  });

  it('an OperationOutcome-only response at HTTP 300+ is REJECTED_BY_NPHIES, with no free text', () => {
    const body = Buffer.from(
      JSON.stringify({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'invalid',
            diagnostics: 'Patient 9912345678 not found',
            details: { coding: [{ code: 'SYNTH-ERR-1' }] },
          },
        ],
      }),
    );
    const c = classifyResponse(http(400, body));
    expect(c).toEqual({
      transport: 'REJECTED_BY_NPHIES',
      issues: [
        { severity: 'error', code: 'invalid', detailCode: 'SYNTH-ERR-1' },
      ],
    });
    expect(JSON.stringify(c)).not.toContain('9912345678');
  });

  it('HTTP 200 with a business error is a domain ERROR, not acceptance', () => {
    const c = classifyResponse(
      http(
        200,
        bundle(
          'claim-response',
          [
            { resourceType: 'ClaimResponse', outcome: 'error' },
            {
              resourceType: 'OperationOutcome',
              issue: [{ severity: 'error', code: 'business-rule' }],
            },
          ],
          { identifier: ASKED, code: 'fatal-error' },
        ),
      ),
    );
    expect(c).toMatchObject({
      transport: 'DELIVERED',
      responseCode: 'fatal-error',
      business: { kind: 'ERROR' },
    });
  });

  it('a queued response is pending', () => {
    const c = classifyResponse(
      http(
        200,
        bundle('claim-response', [
          { resourceType: 'ClaimResponse', outcome: 'queued' },
        ]),
      ),
    );
    expect(c).toMatchObject({
      business: { kind: 'QUEUED' },
      respondsTo: ASKED,
    });
  });

  it('parses response.identifier and response.code', () => {
    for (const code of ['ok', 'transient-error', 'fatal-error'] as const) {
      const c = classifyResponse(
        http(
          200,
          bundle(
            'eligibility-response',
            [
              {
                resourceType: 'CoverageEligibilityResponse',
                outcome: 'complete',
              },
            ],
            {
              identifier: ASKED,
              code,
            },
          ),
        ),
      );
      expect(c).toMatchObject({ responseCode: code, respondsTo: ASKED });
    }
  });

  it('an unknown response code is UNKNOWN', () => {
    const c = classifyResponse(
      http(
        200,
        bundle(
          'claim-response',
          [{ resourceType: 'ClaimResponse', outcome: 'complete' }],
          { identifier: ASKED, code: 'maybe' },
        ),
      ),
    );
    expect(c).toMatchObject({ responseCode: 'UNKNOWN' });
  });

  it('reports the processing outcome separately and never derives a decision from it', () => {
    const complete = classifyResponse(
      http(
        200,
        bundle('claim-response', [
          { resourceType: 'ClaimResponse', outcome: 'complete' },
        ]),
      ),
    );
    expect(complete).toMatchObject({
      business: {
        kind: 'ADJUDICATION',
        processingOutcome: 'complete',
        decision: null,
      },
    });
    const partial = classifyResponse(
      http(
        200,
        bundle('claim-response', [
          { resourceType: 'ClaimResponse', outcome: 'partial' },
        ]),
      ),
    );
    expect(partial).toMatchObject({
      business: {
        kind: 'ADJUDICATION',
        processingOutcome: 'partial',
        decision: null,
      },
    });
  });

  it('reads the decision only when complete and only through the supplied extension URL', () => {
    const url = 'urn:synthetic:adjudication-outcome';
    const ext = [
      { url, valueCodeableConcept: { coding: [{ code: 'SYNTH-APPROVED' }] } },
    ];
    const complete = classifyResponse(
      http(
        200,
        bundle('claim-response', [
          {
            resourceType: 'ClaimResponse',
            outcome: 'complete',
            extension: ext,
          },
        ]),
      ),
      { adjudicationDecisionExtensionUrl: url },
    );
    expect(complete).toMatchObject({
      business: { decision: 'SYNTH-APPROVED' },
    });
    const partial = classifyResponse(
      http(
        200,
        bundle('claim-response', [
          { resourceType: 'ClaimResponse', outcome: 'partial', extension: ext },
        ]),
      ),
      { adjudicationDecisionExtensionUrl: url },
    );
    expect(partial).toMatchObject({ business: { decision: null } });
    const noUrl = classifyResponse(
      http(
        200,
        bundle('claim-response', [
          {
            resourceType: 'ClaimResponse',
            outcome: 'complete',
            extension: ext,
          },
        ]),
      ),
    );
    expect(noUrl).toMatchObject({ business: { decision: null } });
  });

  it('HTTP 200 never maps to acceptance by itself', () => {
    for (const body of [
      Buffer.from('ok'),
      Buffer.from('{}'),
      Buffer.from('[]'),
      Buffer.alloc(0),
    ]) {
      const c = classifyResponse(http(200, body));
      expect(c).toMatchObject({
        transport: 'DELIVERED',
        responseCode: 'UNKNOWN',
        business: { kind: 'UNRECOGNISED' },
      });
    }
  });

  it('a Bundle without a MessageHeader first is UNRECOGNISED', () => {
    const c = classifyResponse(
      http(
        200,
        Buffer.from(
          JSON.stringify({
            resourceType: 'Bundle',
            entry: [{ resource: { resourceType: 'Patient' } }],
          }),
        ),
      ),
    );
    expect(c).toMatchObject({
      responseCode: 'UNKNOWN',
      business: { kind: 'UNRECOGNISED' },
    });
  });

  it('a non-JSON body at HTTP 500 is not a rejection with issues', () => {
    expect(classifyResponse(http(500, Buffer.from('<html>')))).toMatchObject({
      transport: 'DELIVERED',
      business: { kind: 'UNRECOGNISED' },
    });
  });

  it('classifies task, poll and acknowledgement responses and the response tags', () => {
    expect(
      classifyResponse(
        http(
          200,
          bundle('cancel-response', [
            { resourceType: 'Task', status: 'completed' },
          ]),
        ),
      ),
    ).toMatchObject({
      business: { kind: 'TASK_RESULT', taskStatus: 'completed' },
    });
    expect(
      classifyResponse(http(200, bundle('acknowledgement', []))),
    ).toMatchObject({ business: { kind: 'ACK' } });
    const poll = classifyResponse(
      http(
        200,
        bundle(
          'poll-response',
          [{ resourceType: 'Bundle', entry: [] }],
          undefined,
          { tag: [{ code: 'queued-messages' }, { code: 'large-claim' }] },
        ),
      ),
    );
    expect(poll).toMatchObject({
      business: { kind: 'POLL_RESULT' },
      tags: ['queued-messages', 'large-claim'],
    });
    if (
      poll.transport === 'DELIVERED' &&
      poll.business.kind === 'POLL_RESULT'
    ) {
      expect(poll.business.messages).toHaveLength(1);
    }
  });

  it('keeps a task error as a coded value only', () => {
    const c = classifyResponse(
      http(
        200,
        bundle('status-response', [
          {
            resourceType: 'Task',
            status: 'failed',
            output: [
              { valueCodeableConcept: { coding: [{ code: 'SYNTH-E1' }] } },
            ],
          },
        ]),
      ),
    );
    expect(c).toMatchObject({
      business: { kind: 'TASK_RESULT', errors: [{ detailCode: 'SYNTH-E1' }] },
    });
  });
});
