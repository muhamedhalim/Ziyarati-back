import { claimResponseBundle } from '../../test-support/authorization-fixtures';
import { SIMULATED_DECISION_CODES } from '../simulated-response-codes';
import { SIMULATED_DECISION_EXTENSION_URL } from '../../transport/simulated-nphies.gateway';
import { parseClaimResponse } from './claim-response.parser';

const REQ = '99999999-9999-4999-8999-999999999999';
const opts = {
  decisionExtensionUrl: SIMULATED_DECISION_EXTENSION_URL,
  decisionCodes: SIMULATED_DECISION_CODES,
};
const parse = (o: Parameters<typeof claimResponseBundle>[1], p = opts) =>
  parseClaimResponse(claimResponseBundle(REQ, o), p);

describe('shared ClaimResponse parser (T108)', () => {
  it('reads the PROCESSING outcome and, separately, the DECISION when the outcome is complete', () => {
    const p = parse({
      outcome: 'complete',
      decision: 'SYNTH-APPROVED',
      preAuthRef: 'PAREF-1',
      itemSequences: [1],
    });
    expect(p.processingOutcome).toBe('complete');
    expect(p.decision).toBe('APPROVED');
    expect(p.decisionCode).toBe('SYNTH-APPROVED');
    expect(p.preAuthRef).toBe('PAREF-1');
    expect(p.incompleteResponse).toBe(false);
  });

  it.each([
    ['SYNTH-APPROVED', 'APPROVED'],
    ['SYNTH-PARTIALLY-APPROVED', 'PARTIALLY_APPROVED'],
    ['SYNTH-REJECTED', 'REJECTED'],
  ])('decision code %s is %s', (code, decision) => {
    expect(
      parse({ outcome: 'complete', decision: code, itemSequences: [1] })
        .decision,
    ).toBe(decision);
  });

  it('a partial outcome yields NO decision, even when the extension is present', () => {
    const p = parse({
      outcome: 'partial',
      decision: 'SYNTH-APPROVED',
      itemSequences: [1],
    });
    expect(p.processingOutcome).toBe('partial');
    expect(p.decision).toBeNull();
    expect(p.decisionCode).toBeNull();
  });

  it('a queued outcome yields no decision and an error outcome yields none either', () => {
    expect(
      parse({ outcome: 'queued', decision: 'SYNTH-APPROVED' }).decision,
    ).toBeNull();
    expect(
      parse({ outcome: 'error', decision: 'SYNTH-APPROVED' }).decision,
    ).toBeNull();
  });

  it('an unknown decision code is UNRECOGNISED and reported, never mapped by guessing', () => {
    const p = parse({
      outcome: 'complete',
      decision: 'SOMETHING-ELSE',
      itemSequences: [1],
    });
    expect(p.decision).toBe('UNRECOGNISED');
    expect(p.unknownCodes).toContain('decision:SOMETHING-ELSE');
  });

  it('while the extension URL is PENDING (MISS-02) no decision is read at all', () => {
    const p = parse(
      { outcome: 'complete', decision: 'SYNTH-APPROVED', itemSequences: [1] },
      {
        decisionExtensionUrl: null as never,
        decisionCodes: new Map() as never,
      },
    );
    expect(p.decision).toBeNull();
    expect(p.processingOutcome).toBe('complete');
  });

  it('a complete outcome without the decision extension has no decision (HTTP 200 and complete never mean approved)', () => {
    const p = parse({ outcome: 'complete', itemSequences: [1] });
    expect(p.decision).toBeNull();
  });

  it('per item, benefit, tax (amount) and approved-quantity (value) are kept as printed strings', () => {
    const p = parse({
      outcome: 'complete',
      decision: 'SYNTH-APPROVED',
      itemSequences: [1, 2],
    });
    expect(p.items).toHaveLength(2);
    const lines = Object.fromEntries(
      p.items[0].lines.map((l) => [l.category, l]),
    );
    expect(lines.benefit).toMatchObject({
      amount: '80',
      value: null,
      currency: 'SAR',
    });
    expect(lines.tax).toMatchObject({ amount: '12' });
    expect(lines['approved-quantity']).toMatchObject({
      value: '1',
      amount: null,
    });
  });

  it.each(['benefit', 'tax', 'approved-quantity'] as const)(
    'a COMPLETE response missing %s on an item becomes a validation error, never silent',
    (missing) => {
      const p = parse({
        outcome: 'complete',
        decision: 'SYNTH-APPROVED',
        itemSequences: [1],
        omit: [missing],
      });
      expect(p.incompleteResponse).toBe(true);
      expect(p.validationErrors).toEqual([
        {
          rule: 'COMPLETE_MISSING_CATEGORY',
          itemSequence: 1,
          category: missing,
        },
      ]);
    },
  );

  it('the three categories are not required when the outcome is partial or queued', () => {
    const p = parse({
      outcome: 'partial',
      itemSequences: [1],
      omit: ['benefit', 'tax', 'approved-quantity'],
    });
    expect(p.incompleteResponse).toBe(false);
    expect(p.validationErrors).toEqual([]);
  });

  it('rejection categories AD, CV, MN, SE, BE come from the reason code prefix; others are reported unknown', () => {
    const p = parse({
      outcome: 'complete',
      decision: 'SYNTH-REJECTED',
      itemSequences: [1],
      reasonCodes: ['MN-1-1', 'AD-2-3', 'be-9-9', 'ZZ-1-1'],
    });
    expect(p.rejectionCategories.sort()).toEqual(['AD', 'BE', 'MN']);
    expect(p.reasonCodes).toEqual(['MN-1-1', 'AD-2-3', 'be-9-9', 'ZZ-1-1']);
    expect(p.unknownCodes).toContain('reason:ZZ-1-1');
  });

  it('reads the business identifier of the response and the preAuthRef', () => {
    const p = parse({
      outcome: 'queued',
      responseIdentifier: 'RESP-9',
      preAuthRef: 'PAREF-9',
    });
    expect(p.responseIdentifier).toBe('RESP-9');
    expect(p.preAuthRef).toBe('PAREF-9');
  });

  it('reads the reissue reason only through a known extension URL', () => {
    const doc = {
      resourceType: 'Bundle',
      entry: [
        {
          resource: {
            resourceType: 'ClaimResponse',
            outcome: 'complete',
            extension: [
              {
                url: 'urn:test:reissue',
                valueCodeableConcept: { coding: [{ code: 'RE-1' }] },
              },
            ],
          },
        },
      ],
    };
    expect(parseClaimResponse(doc).reissueReason).toBeNull();
    expect(
      parseClaimResponse(doc, { reissueExtensionUrl: 'urn:test:reissue' })
        .reissueReason,
    ).toBe('RE-1');
  });

  it('an unknown outcome literal is reported and is not a processing outcome', () => {
    const doc = {
      resourceType: 'Bundle',
      entry: [
        { resource: { resourceType: 'ClaimResponse', outcome: 'maybe' } },
      ],
    };
    const p = parseClaimResponse(doc);
    expect(p.found).toBe(true);
    expect(p.processingOutcome).toBeNull();
    expect(p.unknownCodes).toContain('outcome:maybe');
  });

  it('coded error details of an OperationOutcome are returned, never the free text', () => {
    const p = parse({ outcome: 'error', errorCode: 'SYNTH-BUSINESS-ERROR' });
    expect(p.processingOutcome).toBe('error');
    expect(p.errorCodes).toEqual(['SYNTH-BUSINESS-ERROR']);
    const bare = parseClaimResponse({
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'error',
          details: {
            coding: [{ code: 'SYNTH-INVALID' }],
            text: 'Jane Doe 1234',
          },
        },
      ],
    });
    expect(bare.found).toBe(false);
    expect(bare.errorCodes).toEqual(['SYNTH-INVALID']);
    expect(JSON.stringify(bare)).not.toContain('Jane Doe');
  });

  it('garbage never throws', () => {
    for (const body of [
      '',
      'nope',
      '[]',
      '{}',
      '{"entry":[null,1,{"resource":5}]}',
    ]) {
      expect(parseClaimResponse(body).found).toBe(false);
    }
  });
});
