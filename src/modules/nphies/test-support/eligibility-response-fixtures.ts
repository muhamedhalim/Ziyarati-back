import { NPHIES_EVENTS, NPHIES_EXTENSIONS } from '../fhir/nphies-contract.v2_7';
import { SIMULATED_EVENT_SYSTEM } from '../fhir/builders/message-bundle.builder';

/**
 * Representative CoverageEligibilityResponse messages for the parser-to-ledger tests (spec 020, Phase 3 close-out).
 *
 * WHAT THESE ARE. The approved baseline, Insurance Services IG V2.7, prints NO sample response body: section 9.2.1.2
 * says "Refer to the Nphies Unified Portal for sample messages" and the portal samples are not part of the approved
 * baseline (MISS-04). So each fixture is built ONLY from what V2.7 does print, and every one names its basis:
 *
 *   - section 7.1.2.1: the `siteEligibility` extension, its URL, its code system and the value `eligible`; it is
 *     "provided if the CoverageEligibilityResponse.outcome is complete"; "other codes" mean not eligible, and V2.7
 *     prints no other code, so the not-eligible value here is a synthetic placeholder;
 *   - change history 4.7.6 and 4.7.8: the extension sits on `CoverageEligibilityResponse.extension` AND on
 *     `CoverageEligibilityResponse.insurance.extension`; `notInForceReason` sits on both too (its URL is not printed);
 *   - section 6.2.11-6.2.13: a message Bundle whose first entry is a MessageHeader carrying `response.identifier`
 *     (the request MessageHeader.id) and `response.code`;
 *   - core FHIR R4: `outcome` (queued | partial | complete | error), `insurance.inforce`, `insurance.item.benefit`,
 *     an `OperationOutcome` for errors.
 *
 * Nothing here claims to be a real NPHIES payload. Every code that V2.7 does not print is a visibly synthetic value.
 */

const SITE_URL =
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-siteEligibility';
const SITE_SYSTEM = NPHIES_EXTENSIONS.SITE_ELIGIBILITY_SYSTEM.value as string;

type Json = Record<string, unknown>;

export interface FixtureExpectation {
  /** State of the outbound message after the response was recorded. */
  messageState: 'DELIVERED' | 'REJECTED' | 'OUTCOME_UNKNOWN';
  /** Status of the eligibility check. */
  checkStatus: 'COMPLETE' | 'ERROR' | 'OUTCOME_UNKNOWN';
  /** `outcome_code` of the check: the raw processing outcome, or null when none could be read. */
  outcomeCode: string | null;
  inforce: boolean | null;
  siteEligibilityCode: string | null;
  benefitCount: number;
  errorCodes: string[];
  /** Status of the coverage after the response was applied (it starts UNVERIFIED). */
  coverageStatus: 'UNVERIFIED' | 'ACTIVE' | 'INACTIVE';
  /** True when the check is linked as the coverage's last eligibility check. */
  coverageLinked: boolean;
}

export interface EligibilityFixture {
  name: string;
  /** Where in V2.7 (or core FHIR) the shape comes from. */
  basis: string;
  group: 'final' | 'partial' | 'missing' | 'unknown';
  httpStatus: number;
  /** The response body for a request whose MessageHeader.id is `requestHeaderId`. */
  body: (requestHeaderId: string) => Buffer;
  expect: FixtureExpectation;
}

const header = (requestHeaderId: string, code = 'ok'): Json => ({
  resourceType: 'MessageHeader',
  id: '00000000-0000-4000-8000-0000000000a1',
  eventCoding: {
    system: SIMULATED_EVENT_SYSTEM,
    code: NPHIES_EVENTS.ELIGIBILITY_RESPONSE.value,
  },
  response: { identifier: requestHeaderId, code },
});

const bundle = (resources: Json[]): Buffer =>
  Buffer.from(
    JSON.stringify({
      resourceType: 'Bundle',
      id: '00000000-0000-4000-8000-0000000000b1',
      type: 'message',
      entry: resources.map((resource) => ({ resource })),
    }),
    'utf8',
  );

const siteExtension = (code: string): Json => ({
  url: SITE_URL,
  valueCodeableConcept: { coding: [{ system: SITE_SYSTEM, code }] },
});

const benefits = (): Json[] => [
  {
    category: { coding: [{ code: 'SYNTH-CATEGORY-1' }] },
    network: { coding: [{ code: 'SYNTH-IN-NETWORK' }] },
    benefit: [
      {
        type: { coding: [{ code: 'SYNTH-BENEFIT-A' }] },
        allowedMoney: { value: 5000, currency: 'SAR' },
        usedMoney: { value: 1250.5, currency: 'SAR' },
      },
      {
        type: { coding: [{ code: 'SYNTH-BENEFIT-B' }] },
        allowedUnsignedInt: 12,
      },
    ],
  },
];

const response = (over: Json): Json => ({
  resourceType: 'CoverageEligibilityResponse',
  id: '00000000-0000-4000-8000-0000000000c1',
  status: 'active',
  ...over,
});

const base = {
  messageState: 'DELIVERED',
  checkStatus: 'COMPLETE',
  outcomeCode: 'complete',
  benefitCount: 0,
  errorCodes: [] as string[],
  coverageLinked: true,
} as const;

export const ELIGIBILITY_RESPONSE_FIXTURES: EligibilityFixture[] = [
  // ----------------------------------------------------------------------------------------------- final
  {
    name: 'complete, in force, siteEligibility "eligible" on the response, benefits',
    basis:
      'V2.7 §7.1.2.1 (sample extension, value eligible), change history 4.7.6; core FHIR benefit shapes',
    group: 'final',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h),
        response({
          outcome: 'complete',
          extension: [siteExtension('eligible')],
          insurance: [{ inforce: true, item: benefits() }],
        }),
      ]),
    expect: {
      ...base,
      inforce: true,
      siteEligibilityCode: 'eligible',
      benefitCount: 2,
      coverageStatus: 'ACTIVE',
    },
  },
  {
    name: 'complete, in force, siteEligibility carried on insurance.extension',
    basis:
      'V2.7 change history 4.7.6 and 4.7.8 (insurance.extension.siteEligibility)',
    group: 'final',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h),
        response({
          outcome: 'complete',
          insurance: [
            { inforce: true, extension: [siteExtension('eligible')] },
          ],
        }),
      ]),
    expect: {
      ...base,
      inforce: true,
      siteEligibilityCode: 'eligible',
      coverageStatus: 'ACTIVE',
    },
  },
  {
    name: 'complete, not in force, a not-eligible site code, a reason extension whose URL is PENDING',
    basis:
      'V2.7 §7.1.2.1 ("other codes" = not eligible; none printed, so SYNTH-NOT-ELIGIBLE); 4.7.8 notInForceReason (URL not printed, MISS-01)',
    group: 'final',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h),
        response({
          outcome: 'complete',
          extension: [
            siteExtension('SYNTH-NOT-ELIGIBLE'),
            {
              url: 'urn:ziyarati:synthetic:not-in-force-reason',
              valueCodeableConcept: { coding: [{ code: 'SYNTH-REASON' }] },
            },
          ],
          insurance: [{ inforce: false }],
        }),
      ]),
    expect: {
      ...base,
      inforce: false,
      siteEligibilityCode: 'SYNTH-NOT-ELIGIBLE',
      coverageStatus: 'INACTIVE',
    },
  },
  {
    name: 'error: outcome error with a coded OperationOutcome, delivered at HTTP 200',
    basis:
      'core FHIR R4 outcome=error + OperationOutcome; R-07 (HTTP 200 never means acceptance)',
    group: 'final',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h),
        response({ outcome: 'error' }),
        {
          resourceType: 'OperationOutcome',
          issue: [
            {
              severity: 'error',
              code: 'business-rule',
              details: { coding: [{ code: 'SYNTH-BUSINESS-ERROR' }] },
              diagnostics:
                'free text that may carry PHI and must never be read or stored',
            },
          ],
        },
      ]),
    expect: {
      ...base,
      checkStatus: 'ERROR',
      outcomeCode: 'error',
      inforce: null,
      siteEligibilityCode: null,
      errorCodes: ['SYNTH-BUSINESS-ERROR'],
      coverageStatus: 'UNVERIFIED',
      coverageLinked: false,
    },
  },
  {
    name: 'a delivered response whose MessageHeader.response.code is transient-error',
    basis:
      'V2.7 §6.2.13 (response.code); T083 (an automatic resend of a transient-error is BLOCKED)',
    group: 'final',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h, 'transient-error'),
        response({ outcome: 'complete', insurance: [{ inforce: true }] }),
      ]),
    expect: {
      ...base,
      checkStatus: 'ERROR',
      outcomeCode: 'complete',
      inforce: null,
      siteEligibilityCode: null,
      coverageStatus: 'UNVERIFIED',
      coverageLinked: false,
    },
  },

  // --------------------------------------------------------------------------- partial / queued (not final)
  {
    name: 'queued: the payer accepted the request but has not answered',
    basis: 'core FHIR outcome=queued; V2.7 §6.4 (eligibility is never polled)',
    group: 'partial',
    httpStatus: 200,
    body: (h) => bundle([header(h), response({ outcome: 'queued' })]),
    expect: {
      ...base,
      checkStatus: 'OUTCOME_UNKNOWN',
      outcomeCode: 'queued',
      inforce: null,
      siteEligibilityCode: null,
      coverageStatus: 'UNVERIFIED',
      coverageLinked: false,
    },
  },
  {
    name: 'partial: some content, including in-force and a site code, that must NOT be applied',
    basis:
      'core FHIR outcome=partial; V2.7 §7.1.2.1 (the site code is provided when the outcome is complete)',
    group: 'partial',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h),
        response({
          outcome: 'partial',
          extension: [siteExtension('eligible')],
          insurance: [{ inforce: true, item: benefits() }],
        }),
      ]),
    expect: {
      ...base,
      checkStatus: 'OUTCOME_UNKNOWN',
      outcomeCode: 'partial',
      inforce: null,
      siteEligibilityCode: null,
      coverageStatus: 'UNVERIFIED',
      coverageLinked: false,
    },
  },

  // ------------------------------------------------------------------------------------------------ missing
  {
    name: 'complete with no insurance element at all',
    basis:
      'core FHIR (insurance is 0..*); V2.7 prints no rule that a complete response carries one',
    group: 'missing',
    httpStatus: 200,
    body: (h) => bundle([header(h), response({ outcome: 'complete' })]),
    expect: {
      ...base,
      inforce: null,
      siteEligibilityCode: null,
      coverageStatus: 'UNVERIFIED',
    },
  },
  {
    name: 'complete, in force, no siteEligibility extension',
    basis:
      'V2.7 §7.1.2.1 (provided when complete) — the parser reports it absent, never guesses a code',
    group: 'missing',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h),
        response({ outcome: 'complete', insurance: [{ inforce: true }] }),
      ]),
    expect: {
      ...base,
      inforce: true,
      siteEligibilityCode: null,
      coverageStatus: 'ACTIVE',
    },
  },
  {
    name: 'complete, in force, no `outcome` field on the response resource',
    basis:
      'core FHIR (outcome is 1..1) — a response that breaks it is not final',
    group: 'missing',
    httpStatus: 200,
    body: (h) =>
      bundle([header(h), response({ insurance: [{ inforce: true }] })]),
    expect: {
      ...base,
      checkStatus: 'OUTCOME_UNKNOWN',
      outcomeCode: null,
      inforce: null,
      siteEligibilityCode: null,
      coverageStatus: 'UNVERIFIED',
      coverageLinked: false,
    },
  },
  {
    name: 'the siteEligibility sample printed literally, with a capital "Coding" key',
    basis:
      'V2.7 §7.1.2.1 prints `"Coding"` (capital C); FHIR JSON is case-sensitive, so the parser does not read it',
    group: 'missing',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h),
        response({
          outcome: 'complete',
          extension: [
            {
              url: SITE_URL,
              valueCodeableConcept: {
                Coding: [{ system: SITE_SYSTEM, code: 'eligible' }],
              },
            },
          ],
          insurance: [{ inforce: true }],
        }),
      ]),
    expect: {
      ...base,
      inforce: true,
      siteEligibilityCode: null,
      coverageStatus: 'ACTIVE',
    },
  },
  {
    name: 'a benefit with no type and an item with no benefit array',
    basis: 'core FHIR (benefit.type is 1..1; item.benefit is 0..*)',
    group: 'missing',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h),
        response({
          outcome: 'complete',
          insurance: [
            {
              inforce: true,
              item: [
                { category: { coding: [{ code: 'SYNTH-CATEGORY-2' }] } },
                { benefit: [{ allowedMoney: { value: 10, currency: 'SAR' } }] },
              ],
            },
          ],
        }),
      ]),
    expect: {
      ...base,
      inforce: true,
      siteEligibilityCode: null,
      benefitCount: 1,
      coverageStatus: 'ACTIVE',
    },
  },

  // ------------------------------------------------------------------------------------------------ unknown
  {
    name: 'an `outcome` value that is not a FHIR code',
    basis:
      'core FHIR (outcome is a required code of 4 values); R-09 (unknown values are kept raw, never mapped)',
    group: 'unknown',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h),
        response({ outcome: 'SYNTH-ON-HOLD', insurance: [{ inforce: true }] }),
      ]),
    expect: {
      ...base,
      checkStatus: 'OUTCOME_UNKNOWN',
      outcomeCode: null,
      inforce: null,
      siteEligibilityCode: null,
      coverageStatus: 'UNVERIFIED',
      coverageLinked: false,
    },
  },
  {
    name: 'complete with a siteEligibility code nobody has seen',
    basis:
      'V2.7 §7.1.2.1 (only "eligible" is printed; the code list is MISS-01) — kept raw',
    group: 'unknown',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h),
        response({
          outcome: 'complete',
          extension: [siteExtension('SYNTH-BRAND-NEW-CODE')],
          insurance: [{ inforce: true }],
        }),
      ]),
    expect: {
      ...base,
      inforce: true,
      siteEligibilityCode: 'SYNTH-BRAND-NEW-CODE',
      coverageStatus: 'ACTIVE',
    },
  },
  {
    name: 'a delivered Bundle with no CoverageEligibilityResponse in it',
    basis:
      'R-07 / XCIX (anything not recognised is OUTCOME_UNKNOWN at the MESSAGE, and is resent)',
    group: 'unknown',
    httpStatus: 200,
    body: (h) => bundle([header(h)]),
    expect: {
      ...base,
      messageState: 'OUTCOME_UNKNOWN',
      checkStatus: 'OUTCOME_UNKNOWN',
      outcomeCode: null,
      inforce: null,
      siteEligibilityCode: null,
      coverageStatus: 'UNVERIFIED',
      coverageLinked: false,
    },
  },
  {
    name: 'a MessageHeader.response.code that is not ok, transient-error or fatal-error',
    basis: 'V2.7 §6.2.13 (response.code); the classifier reports UNKNOWN',
    group: 'unknown',
    httpStatus: 200,
    body: (h) =>
      bundle([
        header(h, 'SYNTH-WEIRD-CODE'),
        response({ outcome: 'complete', insurance: [{ inforce: true }] }),
      ]),
    expect: {
      ...base,
      messageState: 'OUTCOME_UNKNOWN',
      checkStatus: 'OUTCOME_UNKNOWN',
      outcomeCode: null,
      inforce: null,
      siteEligibilityCode: null,
      coverageStatus: 'UNVERIFIED',
      coverageLinked: false,
    },
  },
  {
    name: 'HTTP 200 whose body is not JSON',
    basis: 'R-07 (HTTP 200 with an unreadable body is never acceptance)',
    group: 'unknown',
    httpStatus: 200,
    body: () => Buffer.from('<html>gateway page</html>', 'utf8'),
    expect: {
      ...base,
      messageState: 'OUTCOME_UNKNOWN',
      checkStatus: 'OUTCOME_UNKNOWN',
      outcomeCode: null,
      inforce: null,
      siteEligibilityCode: null,
      coverageStatus: 'UNVERIFIED',
      coverageLinked: false,
    },
  },
];
