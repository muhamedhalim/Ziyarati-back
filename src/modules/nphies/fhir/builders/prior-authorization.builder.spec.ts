import { ClaimTypeRefusedError } from '../claim-types';
import { ContractUnavailableError } from '../nphies-contract.v2_7';
import { SerializationError } from '../serialization';
import { assertOutboundValid } from '../validators/outbound-structural.validator';
import { validateV27ConditionalRules } from '../validators/v27-conditional-rules.validator';
import {
  PriorAuthorizationInput,
  buildPriorAuthorizationRequest,
} from './prior-authorization.builder';

const GUIDS = {
  bundleId: '11111111-1111-4111-8111-111111111111',
  messageHeaderId: '22222222-2222-4222-8222-222222222222',
  claimId: '33333333-3333-4333-8333-333333333333',
  patientId: '44444444-4444-4444-8444-444444444444',
  providerId: '55555555-5555-4555-8555-555555555555',
  insurerId: '66666666-6666-4666-8666-666666666666',
  coverageId: '77777777-7777-4777-8777-777777777777',
  encounterId: '88888888-8888-4888-8888-888888888888',
  practitionerIds: ['99999999-9999-4999-8999-999999999999'],
};

const base = (
  over: Partial<PriorAuthorizationInput> = {},
): PriorAuthorizationInput => ({
  environment: 'simulated',
  claimType: 'PROFESSIONAL',
  senderLicence: 'SYNTH-PROVIDER-LICENCE',
  payerLicence: 'SYNTH-PAYER-LICENCE',
  sourceEndpoint: 'https://simulated.test/provider',
  destinationEndpoint: 'https://simulated.test/payer',
  identifier: {
    system: 'urn:ziyarati:simulated:authorization-identifier',
    value: 'PA-0001',
  },
  patient: { identifierValue: 'SYNTH-IDENTITY-1', birthDate: '1990-05-01' },
  coverage: { memberId: 'SYNTH-MEMBER-1' },
  encounter: {
    classCode: 'AMB',
    classSystem: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
    periodStart: '2026-03-01T00:00:00Z',
  },
  careTeam: [
    {
      sequence: 1,
      practitioner: { system: 'urn:synthetic:practitioner', value: 'DR-1' },
    },
  ],
  diagnoses: [{ sequence: 1, system: 'urn:synthetic:icd', code: 'Z00.0' }],
  items: [
    {
      sequence: 1,
      productOrService: { system: 'urn:synthetic:services', code: 'SVC-1' },
      quantity: 2,
      unitPrice: 50,
      factor: 1,
      tax: 15,
      net: 115,
      currency: 'SAR',
      careTeamSequence: [1],
      diagnosisSequence: [1],
    },
    {
      sequence: 2,
      productOrService: { system: 'urn:synthetic:services', code: 'SVC-2' },
      quantity: 1,
      unitPrice: 20,
      factor: 1,
      tax: 0,
      net: 20,
      currency: 'SAR',
      servicedStart: '2026-03-01',
    },
  ],
  ids: GUIDS,
  timestamp: new Date('2026-03-01T08:00:00Z'),
  ...over,
});

const claimOf = (bytes: Buffer) => {
  const doc = JSON.parse(bytes.toString('utf8'));
  return doc.entry
    .map((e: any) => e.resource)
    .find((r: any) => r.resourceType === 'Claim');
};

describe('structural prior-authorization builder (T105)', () => {
  it('builds a Claim with use=authorization that passes the outbound and the V2.7 conditional validators (T076, T077)', () => {
    const built = buildPriorAuthorizationRequest(base());
    expect(() => assertOutboundValid(built.bundle)).not.toThrow();
    expect(validateV27ConditionalRules(built.bundle)).toEqual([]);
    const claim = claimOf(built.bytes);
    expect(claim.use).toBe('authorization');
    expect(claim.type.coding[0].code).toBe('professional');
    expect(claim.status).toBe('active');
    expect(claim.priority.coding[0].code).toBe('normal');
    expect(claim.identifier[0].value).toBe('PA-0001');
    const header = JSON.parse(built.bytes.toString()).entry[0].resource;
    expect(header.eventCoding.code).toBe('priorauth-request');
    expect(header.focus[0].reference).toBe(`urn:uuid:${GUIDS.claimId}`);
  });

  it('every reference resolves inside the Bundle (care team, diagnoses, coverage, encounter)', () => {
    const built = buildPriorAuthorizationRequest(base());
    const doc = JSON.parse(built.bytes.toString());
    const urls = new Set(doc.entry.map((e: any) => e.fullUrl));
    const claim = claimOf(built.bytes);
    const refs = [
      claim.patient.reference,
      claim.insurer.reference,
      claim.provider.reference,
      claim.insurance[0].coverage.reference,
      claim.careTeam[0].provider.reference,
      claim.item[0].encounter[0].reference,
    ];
    for (const r of refs) expect(urls.has(r)).toBe(true);
  });

  it('carries the items with their amounts, the service date of a service already provided, and a total', () => {
    const claim = claimOf(buildPriorAuthorizationRequest(base()).bytes);
    expect(claim.item).toHaveLength(2);
    expect(claim.item[0].productOrService.coding[0]).toEqual({
      system: 'urn:synthetic:services',
      code: 'SVC-1',
    });
    expect(claim.item[0].net).toEqual({ value: 115, currency: 'SAR' });
    expect(claim.item[0].servicedPeriod).toBeUndefined();
    expect(claim.item[1].servicedPeriod).toEqual({ start: '2026-03-01' });
    expect(claim.total).toEqual({ value: 135, currency: 'SAR' });
    expect(claim.diagnosis[0].diagnosisCodeableConcept.coding[0].code).toBe(
      'Z00.0',
    );
  });

  it('a restatement carries related.claim with relationship=prior, ALL services and the stable preAuthRef', () => {
    const claim = claimOf(
      buildPriorAuthorizationRequest(
        base({
          identifier: {
            system: 'urn:ziyarati:simulated:authorization-identifier',
            value: 'PA-0002',
          },
          restates: {
            system: 'urn:ziyarati:simulated:authorization-identifier',
            value: 'PA-0001',
          },
          preAuthRef: 'PAREF-77',
        }),
      ).bytes,
    );
    expect(claim.related[0].claim.identifier.value).toBe('PA-0001');
    expect(claim.related[0].relationship.coding[0].code).toBe('prior');
    expect(claim.insurance[0].preAuthRef).toEqual(['PAREF-77']);
    expect(claim.item).toHaveLength(2);
  });

  it('refuses a restatement without the preAuthRef of the original', () => {
    expect(() =>
      buildPriorAuthorizationRequest(
        base({ restates: { system: 'urn:x', value: 'PA-0001' } }),
      ),
    ).toThrow(SerializationError);
  });

  it('refuses Institutional and Pharmacy before anything else (T104)', () => {
    for (const t of ['INSTITUTIONAL', 'PHARMACY']) {
      expect(() =>
        buildPriorAuthorizationRequest(base({ claimType: t })),
      ).toThrow(ClaimTypeRefusedError);
    }
  });

  it('is refused outside simulated while the event code and the claim literals are UNRESOLVED (quickstart Q15)', () => {
    for (const environment of ['production', 'oba'] as const) {
      expect(() =>
        buildPriorAuthorizationRequest(base({ environment })),
      ).toThrow(ContractUnavailableError);
    }
  });

  it('the oral literal of Dental stays a simulated candidate only', () => {
    const claim = claimOf(
      buildPriorAuthorizationRequest(base({ claimType: 'DENTAL' })).bytes,
    );
    expect(claim.type.coding[0].code).toBe('oral');
  });

  it('refuses an empty authorization, a duplicate sequence and mixed currencies', () => {
    expect(() => buildPriorAuthorizationRequest(base({ items: [] }))).toThrow(
      SerializationError,
    );
    const [a, b] = base().items;
    expect(() =>
      buildPriorAuthorizationRequest(
        base({ items: [a, { ...b, sequence: 1 }] }),
      ),
    ).toThrow(SerializationError);
    expect(() =>
      buildPriorAuthorizationRequest(
        base({ items: [a, { ...b, currency: 'USD' }] }),
      ),
    ).toThrow(SerializationError);
  });

  it('emits no profile, no extension and no NPHIES terminology of the pending files (MISS-01, MISS-02)', () => {
    const doc = JSON.parse(
      buildPriorAuthorizationRequest(base()).bytes.toString(),
    );
    expect(doc.meta?.profile).toBeUndefined();
    const claim = claimOf(Buffer.from(JSON.stringify(doc)));
    expect(claim.extension).toBeUndefined();
    expect(claim.item[0].extension).toBeUndefined();
  });

  it('the same input rebuilds the same bytes (deterministic ids and timestamp)', () => {
    expect(
      buildPriorAuthorizationRequest(base()).bytes.equals(
        buildPriorAuthorizationRequest(base()).bytes,
      ),
    ).toBe(true);
  });
});
