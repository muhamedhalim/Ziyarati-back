import { NPHIES_EXTENSIONS } from '../nphies-contract.v2_7';
import { parseEligibilityResponse } from './eligibility-response.parser';

const SITE = NPHIES_EXTENSIONS.SITE_ELIGIBILITY_SYSTEM.value as string;

const bundle = (...resources: Array<Record<string, unknown>>) =>
  Buffer.from(
    JSON.stringify({
      resourceType: 'Bundle',
      type: 'message',
      entry: resources.map((resource) => ({ resource })),
    }),
  );

const header = { resourceType: 'MessageHeader', id: 'x' };

describe('parseEligibilityResponse (T098)', () => {
  it('reads a complete response: outcome, in-force, site eligibility and benefits', () => {
    const out = parseEligibilityResponse(
      bundle(header, {
        resourceType: 'CoverageEligibilityResponse',
        outcome: 'complete',
        insurance: [
          {
            inforce: true,
            extension: [
              {
                url: 'urn:any-url-the-parser-does-not-need',
                valueCodeableConcept: {
                  coding: [{ system: SITE, code: 'SYNTH-ELIGIBLE' }],
                },
              },
            ],
            item: [
              {
                category: { coding: [{ code: 'SYNTH-CAT-1' }] },
                network: { coding: [{ code: 'in' }] },
                benefit: [
                  {
                    type: { coding: [{ code: 'SYNTH-BEN-1' }] },
                    allowedMoney: { value: 1500.5, currency: 'SAR' },
                    usedMoney: { value: 200, currency: 'SAR' },
                  },
                  {
                    type: { coding: [{ code: 'SYNTH-BEN-2' }] },
                    allowedUnsignedInt: 12,
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(out).toMatchObject({
      found: true,
      outcome: 'complete',
      inforce: true,
      siteEligibility: { system: SITE, code: 'SYNTH-ELIGIBLE' },
      notInForceReason: null,
      errorCodes: [],
      unknownCodes: [],
    });
    expect(out.benefits).toEqual([
      {
        category: 'SYNTH-CAT-1',
        type: 'SYNTH-BEN-1',
        network: 'in',
        unit: null,
        term: null,
        allowed: '1500.5',
        used: '200',
        currency: 'SAR',
      },
      {
        category: 'SYNTH-CAT-1',
        type: 'SYNTH-BEN-2',
        network: 'in',
        unit: null,
        term: null,
        allowed: '12',
        used: null,
        currency: null,
      },
    ]);
  });

  it('keeps an unknown outcome and an unknown site code RAW and never maps them', () => {
    const out = parseEligibilityResponse(
      bundle(header, {
        resourceType: 'CoverageEligibilityResponse',
        outcome: 'something-new',
        insurance: [
          {
            extension: [
              {
                valueCodeableConcept: {
                  coding: [{ system: SITE, code: 'BRAND-NEW-CODE' }],
                },
              },
            ],
          },
        ],
      }),
    );
    expect(out.outcome).toBeNull();
    expect(out.unknownCodes).toEqual(['outcome:something-new']);
    expect(out.siteEligibility?.code).toBe('BRAND-NEW-CODE');
  });

  it('a site-eligibility coding with another system is ignored', () => {
    const out = parseEligibilityResponse(
      bundle(header, {
        resourceType: 'CoverageEligibilityResponse',
        outcome: 'complete',
        insurance: [
          {
            extension: [
              {
                valueCodeableConcept: {
                  coding: [{ system: 'urn:other', code: 'X' }],
                },
              },
            ],
          },
        ],
      }),
    );
    expect(out.siteEligibility).toBeNull();
  });

  it('reports not-in-force with no reason while the reason extension URL is PENDING', () => {
    const out = parseEligibilityResponse(
      bundle(header, {
        resourceType: 'CoverageEligibilityResponse',
        outcome: 'complete',
        insurance: [
          {
            inforce: false,
            extension: [
              {
                url: 'urn:guess',
                valueCodeableConcept: { coding: [{ code: 'EXPIRED' }] },
              },
            ],
          },
        ],
      }),
    );
    expect(out.inforce).toBe(false);
    expect(out.notInForceReason).toBeNull();
  });

  it('reads coded errors from an accompanying OperationOutcome and never the free text', () => {
    const out = parseEligibilityResponse(
      bundle(
        header,
        { resourceType: 'CoverageEligibilityResponse', outcome: 'error' },
        {
          resourceType: 'OperationOutcome',
          issue: [
            {
              severity: 'error',
              code: 'business-rule',
              details: { coding: [{ code: 'SYNTH-BUSINESS-ERROR' }] },
              diagnostics: 'Patient 1000000001 has no coverage',
            },
          ],
        },
      ),
    );
    expect(out.outcome).toBe('error');
    expect(out.errorCodes).toEqual(['SYNTH-BUSINESS-ERROR']);
    expect(JSON.stringify(out)).not.toContain('1000000001');
  });

  it('reads a bare OperationOutcome (an HTTP 4xx rejection)', () => {
    const out = parseEligibilityResponse(
      Buffer.from(
        JSON.stringify({
          resourceType: 'OperationOutcome',
          issue: [{ details: { coding: [{ code: 'SYNTH-INVALID' }] } }],
        }),
      ),
    );
    expect(out.found).toBe(false);
    expect(out.errorCodes).toEqual(['SYNTH-INVALID']);
  });

  it.each([
    ['not json', Buffer.from('<html>')],
    ['an array', Buffer.from('[]')],
    ['empty', Buffer.from('')],
    ['no response resource', bundle(header)],
    [
      'hostile shapes',
      bundle(header, {
        resourceType: 'CoverageEligibilityResponse',
        insurance: 'x',
        outcome: 7,
      }),
    ],
  ])('never throws on %s and reports nothing readable', (_n, body) => {
    const out = parseEligibilityResponse(body);
    expect(out.inforce).toBeNull();
    expect(out.benefits).toEqual([]);
  });
});
