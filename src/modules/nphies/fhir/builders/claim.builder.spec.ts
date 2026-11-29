import { ClaimTypeRefusedError } from '../claim-types';
import { ContractUnavailableError } from '../nphies-contract.v2_7';
import { SerializationError } from '../serialization';
import { assertOutboundValid } from '../validators/outbound-structural.validator';
import { validateV27ConditionalRules } from '../validators/v27-conditional-rules.validator';
import {
  ClaimRequestInput,
  buildClaimRequest,
  emergencyInstant,
} from './claim.builder';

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

const base = (over: Partial<ClaimRequestInput> = {}): ClaimRequestInput => ({
  environment: 'simulated',
  claimType: 'PROFESSIONAL',
  senderLicence: 'SYNTH-PROVIDER-LICENCE',
  payerLicence: 'SYNTH-PAYER-LICENCE',
  sourceEndpoint: 'https://simulated.test/provider',
  destinationEndpoint: 'https://simulated.test/payer',
  identifier: { system: 'urn:ziyarati:simulated:claim-id', value: 'CL-0001' },
  episodeIdentifier: {
    system: 'urn:ziyarati:simulated:claim-id',
    value: 'EP-0001',
  },
  patientInvoiceSystem: 'urn:ziyarati:simulated:claim-id',
  patient: { identifierValue: 'SYNTH-IDENTITY-1', birthDate: '1990-05-01' },
  coverage: { memberId: 'SYNTH-MEMBER-1' },
  encounter: {
    classCode: 'AMB',
    classSystem: 'urn:ziyarati:simulated:encounter-class',
    periodStart: '2027-03-01T00:00:00Z',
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
      servicedStart: '2027-03-01',
      patientInvoiceIdentifier: 'PINV-1',
      patientShare: 0,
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
      servicedStart: '2027-03-01',
      patientInvoiceIdentifier: 'PINV-1',
      patientShare: 5.5,
    },
  ],
  ids: GUIDS,
  timestamp: new Date('2027-03-01T08:00:00Z'),
  ...over,
});

const parts = (bytes: Buffer) => {
  const doc = JSON.parse(bytes.toString('utf8'));
  const res = doc.entry.map((e: any) => e.resource);
  return {
    doc,
    header: res[0],
    claim: res.find((r: any) => r.resourceType === 'Claim'),
    encounter: res.find((r: any) => r.resourceType === 'Encounter'),
  };
};

describe('structural Claim builder (T120, T133 builder part; V2.7 §7.4.2, §9.19)', () => {
  it('builds a Claim use=claim that passes the outbound and the V2.7 conditional validators', () => {
    const built = buildClaimRequest(base());
    expect(() => assertOutboundValid(built.bundle)).not.toThrow();
    expect(validateV27ConditionalRules(built.bundle)).toEqual([]);
    const { claim, header } = parts(built.bytes);
    expect(claim.use).toBe('claim');
    expect(claim.status).toBe('active');
    expect(claim.identifier[0].value).toBe('CL-0001');
    expect(header.eventCoding.code).toBe('claim-request');
    expect(claim.total).toEqual({ value: 135, currency: 'SAR' });
  });

  it('carries extension-episode at Claim level (mandatory)', () => {
    const { claim } = parts(buildClaimRequest(base()).bytes);
    expect(claim.extension).toHaveLength(1);
    expect(claim.extension[0].valueIdentifier.value).toBe('EP-0001');
    expect(() =>
      buildClaimRequest(
        base({ episodeIdentifier: { system: 's', value: '  ' } }),
      ),
    ).toThrow(SerializationError);
  });

  it('carries the patient-invoice extension on EVERY item, and refuses an item without one', () => {
    const { claim } = parts(buildClaimRequest(base()).bytes);
    for (const item of claim.item) {
      const urls = item.extension.map((e: any) => e.url);
      expect(urls).toHaveLength(2);
      expect(
        item.extension.find((e: any) => e.valueIdentifier)?.valueIdentifier
          .value,
      ).toBe('PINV-1');
    }
    const items = base().items.map((i, idx) =>
      idx === 1 ? { ...i, patientInvoiceIdentifier: '' } : i,
    );
    expect(() => buildClaimRequest(base({ items }))).toThrow(/patient invoice/);
  });

  it('patientShare is exactly the amount passed as collected, zero when none; never an estimate', () => {
    const { claim } = parts(buildClaimRequest(base()).bytes);
    const shares = claim.item.map(
      (i: any) => i.extension.find((e: any) => e.valueMoney).valueMoney,
    );
    expect(shares).toEqual([
      { value: 0, currency: 'SAR' },
      { value: 5.5, currency: 'SAR' },
    ]);
    const negative = base().items.map((i) => ({ ...i, patientShare: -1 }));
    expect(() => buildClaimRequest(base({ items: negative }))).toThrow(
      SerializationError,
    );
    const nan = base().items.map((i) => ({ ...i, patientShare: Number.NaN }));
    expect(() => buildClaimRequest(base({ items: nan }))).toThrow(
      SerializationError,
    );
  });

  it('insurance.preAuthRef[] lists every cited authorization once, and nothing when none', () => {
    const none = parts(buildClaimRequest(base()).bytes).claim;
    expect(none.insurance[0].preAuthRef).toBeUndefined();
    const two = parts(
      buildClaimRequest(base({ preAuthRefs: ['PA-REF-1', 'PA-REF-2'] })).bytes,
    ).claim;
    expect(two.insurance[0].preAuthRef).toEqual(['PA-REF-1', 'PA-REF-2']);
    expect(() => buildClaimRequest(base({ preAuthRefs: ['X', 'X'] }))).toThrow(
      /listed once/,
    );
    expect(() => buildClaimRequest(base({ preAuthRefs: [' '] }))).toThrow(
      /empty reference/,
    );
  });

  it('Claim.accident is built when the snapshot carries one, and absent otherwise', () => {
    expect(
      parts(buildClaimRequest(base()).bytes).claim.accident,
    ).toBeUndefined();
    const { claim } = parts(
      buildClaimRequest(base({ accident: { type: 'MVA', date: '2027-02-28' } }))
        .bytes,
    );
    expect(claim.accident.date).toBe('2027-02-28');
    expect(claim.accident.type.coding[0].code).toBe('MVA');
    expect(() =>
      buildClaimRequest(base({ accident: { type: 'WPA', date: '2027-2-8' } })),
    ).toThrow(SerializationError);
  });

  it('refuses Institutional, Pharmacy and unknown claim types before anything is built', () => {
    for (const t of ['INSTITUTIONAL', 'PHARMACY', 'xyz']) {
      expect(() => buildClaimRequest(base({ claimType: t }))).toThrow(
        ClaimTypeRefusedError,
      );
    }
  });

  it('is refused outside simulated, because every literal is a registry candidate (refusal tested for oba and production)', () => {
    for (const environment of ['oba', 'production'] as const) {
      expect(() => buildClaimRequest(base({ environment }))).toThrow(
        ContractUnavailableError,
      );
    }
  });

  it('needs at least one item, one currency and unique sequences', () => {
    expect(() => buildClaimRequest(base({ items: [] }))).toThrow(
      /at least one/,
    );
    const mixed = base().items.map((i, idx) =>
      idx === 1 ? { ...i, currency: 'USD' } : i,
    );
    expect(() => buildClaimRequest(base({ items: mixed }))).toThrow(
      /one currency/,
    );
    const dup = base().items.map((i) => ({ ...i, sequence: 1 }));
    expect(() => buildClaimRequest(base({ items: dup }))).toThrow(/duplicate/);
  });

  describe('emergency (decision D-EMER-01, V2.7 §9.19)', () => {
    const emergency = {
      encounterStart: '2027-03-01T10:15+03:00',
      triageDate: '2027-03-01T10:20+03:00',
      emergencyServiceStart: '2027-03-01T10:30:45+03:00',
    };

    it('a Professional emergency claim has subType EMR, an EMER encounter, and second-precision stamps (seconds default to 00)', () => {
      const built = buildClaimRequest(
        base({ emergency, encounter: undefined }),
      );
      expect(() => assertOutboundValid(built.bundle)).not.toThrow();
      expect(validateV27ConditionalRules(built.bundle)).toEqual([]);
      const { claim, encounter } = parts(built.bytes);
      expect(claim.subType.coding[0].code).toBe('EMR');
      expect(encounter.class.code).toBe('EMER');
      expect(encounter.period.start).toBe('2027-03-01T10:15:00+03:00');
      expect(encounter.extension.map((e: any) => e.valueDateTime)).toEqual([
        '2027-03-01T10:20:00+03:00',
        '2027-03-01T10:30:45+03:00',
      ]);
    });

    it('an emergency on Dental or Vision is refused', () => {
      for (const claimType of ['DENTAL', 'VISION']) {
        expect(() => buildClaimRequest(base({ claimType, emergency }))).toThrow(
          /Professional/,
        );
      }
    });

    it('a coded emergency field is refused, never ignored (T134 is blocked)', () => {
      expect(() =>
        buildClaimRequest(
          base({ emergency: { ...emergency, codedFields: { triage: 'x' } } }),
        ),
      ).toThrow(/T134/);
    });

    it('minutes and a zone are required; a missing minute or zone is refused', () => {
      expect(() => emergencyInstant('x', '2027-03-01T10Z')).toThrow(
        SerializationError,
      );
      expect(() => emergencyInstant('x', '2027-03-01T10:15')).toThrow(
        SerializationError,
      );
      expect(() => emergencyInstant('x', '2027-03-01')).toThrow(
        SerializationError,
      );
      expect(emergencyInstant('x', '2027-03-01T10:15Z')).toBe(
        '2027-03-01T10:15:00Z',
      );
    });

    it('the conditional validator refuses an EMER encounter with no EMR claim and an EMR claim with no EMER encounter', () => {
      const ok = buildClaimRequest(base({ emergency })).bundle as any;
      const noSubType = JSON.parse(JSON.stringify(ok));
      for (const e of noSubType.entry) delete e.resource.subType;
      expect(
        validateV27ConditionalRules(noSubType).map((i) => i.rule),
      ).toContain('emergency-encounter-needs-emr-subtype');
      const noEncounter = JSON.parse(JSON.stringify(ok));
      noEncounter.entry = noEncounter.entry.filter(
        (e: any) => e.resource.resourceType !== 'Encounter',
      );
      for (const e of noEncounter.entry) {
        if (e.resource.item) {
          for (const i of e.resource.item) delete i.encounter;
        }
      }
      expect(
        validateV27ConditionalRules(noEncounter).map((i) => i.rule),
      ).toContain('emr-subtype-needs-emergency-encounter');
    });

    it('the validator refuses a period or stamps without seconds', () => {
      const ok = buildClaimRequest(base({ emergency })).bundle as any;
      const doc = JSON.parse(JSON.stringify(ok));
      const enc = doc.entry.find(
        (e: any) => e.resource.resourceType === 'Encounter',
      ).resource;
      enc.period.start = '2027-03-01T10:15+03:00';
      enc.extension[0].valueDateTime = '2027-03-01T10:20+03:00';
      const rules = validateV27ConditionalRules(doc).map((i) => i.rule);
      expect(rules).toEqual(
        expect.arrayContaining([
          'emergency-period-to-the-second',
          'emergency-triage-and-service-start-to-the-second',
        ]),
      );
    });
  });
});
