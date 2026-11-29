import { ContractUnavailableError } from '../nphies-contract.v2_7';
import { SerializationError } from '../serialization';
import { assertOutboundValid } from '../validators/outbound-structural.validator';
import {
  EligibilityRequestInput,
  buildEligibilityRequest,
} from './eligibility-request.builder';

const G = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const base = (
  over: Partial<EligibilityRequestInput> = {},
): EligibilityRequestInput => ({
  environment: 'simulated',
  purpose: 'validation',
  senderLicence: 'SYNTH-PROVIDER',
  payerLicence: 'SYNTH-PAYER',
  sourceEndpoint: 'https://simulated.test/provider',
  destinationEndpoint: 'https://simulated.test/payer',
  servicedDate: '2026-11-28',
  patient: { identifierValue: 'SYNTH-1000000001', birthDate: '1990-05-17' },
  coverage: { memberId: 'SYNTH-MEMBER-77' },
  timestamp: new Date('2026-11-28T10:00:00Z'),
  ...over,
});

const entries = (b: { bundle: Record<string, any> }) =>
  (b.bundle.entry as Array<{ resource: Record<string, any> }>).map(
    (e) => e.resource,
  );

describe('buildEligibilityRequest (T097)', () => {
  it('builds a message Bundle that passes the outbound structural validator (T076)', () => {
    const built = buildEligibilityRequest(base());
    expect(() => assertOutboundValid(built.bundle)).not.toThrow();
    const [header, focus] = entries(built);
    expect(header.resourceType).toBe('MessageHeader');
    expect(header.eventCoding.code).toBe('eligibility-request');
    expect(focus.resourceType).toBe('CoverageEligibilityRequest');
  });

  it.each(['validation', 'benefits'] as const)(
    'the %s purpose carries the coverage and refers to every resource by urn:uuid',
    (purpose) => {
      const built = buildEligibilityRequest(base({ purpose }));
      const res = entries(built);
      const focus = res[1];
      expect(focus.purpose).toEqual([purpose]);
      const urns = new Set(
        (built.bundle.entry as Array<{ fullUrl: string }>).map(
          (e) => e.fullUrl,
        ),
      );
      for (const ref of [
        focus.patient.reference,
        focus.insurer.reference,
        focus.provider.reference,
        focus.insurance[0].coverage.reference,
      ]) {
        expect(urns.has(ref)).toBe(true);
      }
      const coverage = res.find((r) => r.resourceType === 'Coverage');
      expect(coverage?.beneficiary.reference).toBe(focus.patient.reference);
      expect(coverage?.payor[0].reference).toBe(focus.insurer.reference);
    },
  );

  it('a discovery request carries no coverage and no insurance element', () => {
    const built = buildEligibilityRequest(
      base({ purpose: 'discovery', coverage: undefined }),
    );
    const res = entries(built);
    expect(res.some((r) => r.resourceType === 'Coverage')).toBe(false);
    expect(res[1].insurance).toBeUndefined();
    expect(res[1].purpose).toEqual(['discovery']);
  });

  it('refuses a validation without a coverage, a discovery with one, and an unknown purpose', () => {
    expect(() =>
      buildEligibilityRequest(base({ coverage: undefined })),
    ).toThrow(SerializationError);
    expect(() =>
      buildEligibilityRequest(base({ purpose: 'discovery' })),
    ).toThrow(SerializationError);
    expect(() =>
      buildEligibilityRequest(base({ purpose: 'auth-requirements' as never })),
    ).toThrow(SerializationError);
  });

  it('emits no profile, no extension and no element of the unconfirmed profile (MISS-01 / T072)', () => {
    const built = buildEligibilityRequest(base());
    const json = JSON.stringify(built.bundle);
    expect(json).not.toContain('"meta"');
    expect(json).not.toContain('"profile"');
    expect(json).not.toContain('"extension"');
  });

  it('the same ids rebuild the same bytes (an idempotent retry never regenerates anything)', () => {
    const ids = {
      bundleId: G(1),
      messageHeaderId: G(2),
      requestId: G(3),
      patientId: G(4),
      providerId: G(5),
      insurerId: G(6),
      coverageId: G(7),
    };
    const a = buildEligibilityRequest(base({ ids }));
    const b = buildEligibilityRequest(base({ ids }));
    expect(a.bytes.equals(b.bytes)).toBe(true);
    expect(a.bundleId).toBe(G(1));
  });

  it('refuses a date that is not complete and a bad GUID', () => {
    expect(() =>
      buildEligibilityRequest(base({ servicedDate: '2026-11' })),
    ).toThrow(SerializationError);
    expect(() =>
      buildEligibilityRequest(base({ ids: { bundleId: 'not-a-guid' } })),
    ).toThrow(SerializationError);
  });

  it('is refused for OBA (T063) and for production (the patient and coverage systems are unresolved)', () => {
    expect(() =>
      buildEligibilityRequest(base({ environment: 'oba' })),
    ).toThrow();
    expect(() =>
      buildEligibilityRequest(base({ environment: 'production' })),
    ).toThrow(ContractUnavailableError);
  });
});
