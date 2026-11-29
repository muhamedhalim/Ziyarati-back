import { randomUUID } from 'node:crypto';

import { NPHIES_EVENTS } from '../nphies-contract.v2_7';
import {
  buildEncounter,
  buildOrganization,
  buildPatient,
  buildPractitioner,
} from '../builders/referenced-resources.builder';
import { buildMessageBundle } from '../builders/message-bundle.builder';
import {
  OutboundInvalidError,
  assertOutboundValid,
  validateOutboundStructure,
} from './outbound-structural.validator';
import { validateV27ConditionalRules } from './v27-conditional-rules.validator';
import { processInbound } from './inbound.validator';

const P = randomUUID();
const E = randomUUID();

function good(
  extra: any[] = [],
  focus: any = { resourceType: 'Claim', item: [] },
) {
  return buildMessageBundle({
    environment: 'simulated',
    event: NPHIES_EVENTS.ELIGIBILITY_REQUEST,
    senderLicence: 'SYNTH-P',
    destinationLicence: 'SYNTH-I',
    sourceEndpoint: 'https://synthetic.example.test/p',
    destinationEndpoint: 'https://synthetic.example.test/i',
    focus,
    resources: extra,
  });
}
const rules = (issues: any[]) => issues.map((i) => i.rule);

describe('referenced resource builders (T074)', () => {
  it('emit only identifiers, birth date, class and period', () => {
    const patient = buildPatient({
      identifiers: [{ system: 'urn:synthetic:id', value: '1' }],
      birthDate: '1990-05-01',
    });
    expect(Object.keys(patient).sort()).toEqual([
      'birthDate',
      'identifier',
      'resourceType',
    ]);
    expect(
      Object.keys(
        buildOrganization({ identifiers: [{ system: 's', value: 'v' }] }),
      ).sort(),
    ).toEqual(['identifier', 'resourceType']);
    expect(
      Object.keys(
        buildPractitioner({ identifiers: [{ system: 's', value: 'v' }] }),
      ).sort(),
    ).toEqual(['identifier', 'resourceType']);
    const enc = buildEncounter({
      status: 'finished',
      classCode: 'AMB',
      classSystem: 'urn:synthetic:class',
      patientRef: `urn:uuid:${P}`,
      periodStart: '2026-11-01T09:00:00Z',
    });
    expect(enc.period).toEqual({ start: '2026-11-01T09:00:00Z' });
  });
  it('refuse an incomplete birth date', () => {
    expect(() =>
      buildPatient({ identifiers: [], birthDate: '1990-05' }),
    ).toThrow();
  });
});

describe('outbound structural validator (T076)', () => {
  it('accepts a built bundle', () => {
    expect(validateOutboundStructure(good().bundle)).toEqual([]);
    expect(() => assertOutboundValid(good().bundle)).not.toThrow();
  });
  it.each([
    ['bundle-type-message', (b: any) => (b.type = 'collection')],
    ['bundle-id-guid', (b: any) => (b.id = 'x')],
    ['timestamp-with-zone', (b: any) => (b.timestamp = '2026-11-28T10:00:00')],
    ['messageheader-first', (b: any) => b.entry.reverse()],
    ['fullurl', (b: any) => delete b.entry[1].fullUrl],
    ['sender', (b: any) => delete b.entry[0].resource.sender],
    ['destination', (b: any) => delete b.entry[0].resource.destination],
    ['event-coding', (b: any) => delete b.entry[0].resource.eventCoding],
    ['no-empty-element', (b: any) => (b.entry[1].resource.note = '')],
    [
      'focus-resolves',
      (b: any) => (b.entry[0].resource.focus[0].reference = 'urn:uuid:missing'),
    ],
  ])('refuses a bundle failing %s', (rule, mutate) => {
    const b = JSON.parse(JSON.stringify(good().bundle));
    mutate(b);
    expect(rules(validateOutboundStructure(b))).toContain(rule);
    expect(() => assertOutboundValid(b)).toThrow(OutboundInvalidError);
  });
  it('refuses a non-object', () => {
    expect(validateOutboundStructure(null)).not.toEqual([]);
  });
});

describe('V2.7 conditional rules (T077)', () => {
  const claim = (over: any = {}) => ({
    resourceType: 'Claim',
    id: randomUUID(),
    item: [],
    ...over,
  });

  it('passes a clean bundle', () => {
    expect(validateV27ConditionalRules(good().bundle)).toEqual([]);
  });

  it('every reference resolves in the same bundle (§9.1-§9.21)', () => {
    const bad = good([], {
      resourceType: 'Claim',
      patient: { reference: 'urn:uuid:not-in-bundle' },
    });
    expect(rules(validateV27ConditionalRules(bad.bundle))).toContain(
      'reference-resolves-in-bundle',
    );
    const ok = good([{ resourceType: 'Patient', id: P }], {
      resourceType: 'Claim',
      patient: { reference: `urn:uuid:${P}` },
    });
    expect(validateV27ConditionalRules(ok.bundle)).toEqual([]);
  });

  it('birth date: after 1900, not in the future, not after the encounter start (§6.3.11)', () => {
    const mk = (birthDate: string) =>
      good([
        { resourceType: 'Patient', id: P, birthDate },
        {
          resourceType: 'Encounter',
          id: E,
          period: { start: '2026-11-01T09:00:00Z' },
        },
      ]).bundle;
    const now = new Date('2026-11-28T00:00:00Z');
    expect(
      rules(validateV27ConditionalRules(mk('1899-12-31'), { now })),
    ).toContain('birthdate-after-1900');
    expect(
      rules(validateV27ConditionalRules(mk('2027-01-01'), { now })),
    ).toContain('birthdate-not-future');
    expect(
      rules(validateV27ConditionalRules(mk('2026-11-15'), { now })),
    ).toContain('birthdate-before-encounter');
    expect(validateV27ConditionalRules(mk('1990-05-01'), { now })).toEqual([]);
  });

  it('days-supply on every medication item (§3.5)', () => {
    const isMed = (i: any) => i.sequence === 1;
    const without = good([], claim({ item: [{ sequence: 1 }] }));
    expect(
      rules(
        validateV27ConditionalRules(without.bundle, {
          isMedicationItem: isMed,
        }),
      ),
    ).toContain('days-supply-on-medication-item');
    const withIt = good(
      [],
      claim({
        item: [{ sequence: 1, informationSequence: [7] }],
        supportingInfo: [
          { sequence: 7, category: { coding: [{ code: 'days-supply' }] } },
        ],
      }),
    );
    expect(
      validateV27ConditionalRules(withIt.bundle, { isMedicationItem: isMed }),
    ).toEqual([]);
    // with the default empty hook no item is a medication item, so the rule is inactive
    expect(validateV27ConditionalRules(without.bundle)).toEqual([]);
  });

  it('investigation result: text for "Other", attachment where required (§6.3.11)', () => {
    const hooks = {
      investigationResultCategory: 'SYNTH-INV',
      investigationOtherCodes: new Set(['OTHER']),
      investigationAttachmentCodes: new Set(['NEEDS-ATT']),
    };
    const other = good(
      [],
      claim({
        supportingInfo: [
          {
            sequence: 1,
            category: { coding: [{ code: 'SYNTH-INV' }] },
            valueCodeableConcept: { coding: [{ code: 'OTHER' }] },
          },
        ],
      }),
    );
    expect(rules(validateV27ConditionalRules(other.bundle, hooks))).toContain(
      'investigation-other-needs-text',
    );
    const att = good(
      [],
      claim({
        supportingInfo: [
          {
            sequence: 1,
            category: { coding: [{ code: 'SYNTH-INV' }] },
            valueCodeableConcept: { coding: [{ code: 'NEEDS-ATT' }] },
          },
        ],
      }),
    );
    expect(rules(validateV27ConditionalRules(att.bundle, hooks))).toContain(
      'investigation-needs-attachment',
    );
    const okOther = good(
      [],
      claim({
        supportingInfo: [
          {
            sequence: 1,
            category: { coding: [{ code: 'SYNTH-INV' }] },
            valueString: 'free',
            valueCodeableConcept: { coding: [{ code: 'OTHER' }] },
          },
        ],
      }),
    );
    expect(validateV27ConditionalRules(okOther.bundle, hooks)).toEqual([]);
  });

  it('accident and morphology through the list hooks (§6.3.12, §6.3.11)', () => {
    const hooks = {
      accidentDiagnosisCodes: new Set(['SYNTH-RTA']),
      morphologyDiagnosisCodes: new Set(['SYNTH-MORPH']),
      morphologyCategory: 'morphology',
    };
    const diag = (code: string) => [
      { sequence: 1, diagnosisCodeableConcept: { coding: [{ code }] } },
    ];
    expect(
      rules(
        validateV27ConditionalRules(
          good([], claim({ diagnosis: diag('SYNTH-RTA') })).bundle,
          hooks,
        ),
      ),
    ).toContain('accident-required');
    expect(
      validateV27ConditionalRules(
        good(
          [],
          claim({
            diagnosis: diag('SYNTH-RTA'),
            accident: {
              type: { coding: [{ code: 'MVA' }] },
              date: '2026-11-01',
            },
          }),
        ).bundle,
        hooks,
      ),
    ).toEqual([]);
    expect(
      rules(
        validateV27ConditionalRules(
          good([], claim({ diagnosis: diag('SYNTH-MORPH') })).bundle,
          hooks,
        ),
      ),
    ).toContain('morphology-required');
    // empty lists (the default until T132) switch the rules off
    expect(
      validateV27ConditionalRules(
        good([], claim({ diagnosis: diag('SYNTH-RTA') })).bundle,
      ),
    ).toEqual([]);
  });

  it('attachment: data or url, a title, size with url (§3.1, §3.4.1)', () => {
    const att = (a: any) =>
      good([], claim({ supportingInfo: [{ sequence: 1, valueAttachment: a }] }))
        .bundle;
    expect(rules(validateV27ConditionalRules(att({ title: 't' })))).toContain(
      'attachment-data-or-url',
    );
    expect(rules(validateV27ConditionalRules(att({ data: 'QQ==' })))).toContain(
      'attachment-title',
    );
    expect(
      rules(
        validateV27ConditionalRules(
          att({ url: 'https://x.test/a', title: 't' }),
        ),
      ),
    ).toContain('attachment-size-with-url');
    expect(
      validateV27ConditionalRules(
        att({ url: 'https://x.test/a', title: 't', size: 10 }),
      ),
    ).toEqual([]);
    expect(
      validateV27ConditionalRules(att({ data: 'QQ==', title: 't' })),
    ).toEqual([]);
  });

  it('an EMER encounter alone breaks the D-EMER-01 rules (T133): no EMR subtype, no second-precision period or stamps', () => {
    const b = good([
      { resourceType: 'Encounter', id: E, class: { code: 'EMER' } },
    ]).bundle;
    expect(rules(validateV27ConditionalRules(b))).toEqual(
      expect.arrayContaining([
        'emergency-encounter-needs-emr-subtype',
        'emergency-period-to-the-second',
        'emergency-triage-and-service-start-to-the-second',
      ]),
    );
    const amb = good([
      { resourceType: 'Encounter', id: E, class: { code: 'AMB' } },
    ]).bundle;
    expect(validateV27ConditionalRules(amb)).toEqual([]);
  });

  it('every issue cites a V2.7 section', () => {
    const b = good([
      { resourceType: 'Encounter', id: E, class: { code: 'EMER' } },
    ]).bundle;
    for (const i of validateV27ConditionalRules(b))
      expect(i.section).toMatch(/V2\.7 §/);
  });
});

describe('inbound pipeline (T078)', () => {
  const msg = () =>
    Buffer.from(
      JSON.stringify({
        resourceType: 'Bundle',
        type: 'message',
        entry: [
          {
            resource: {
              resourceType: 'MessageHeader',
              id: randomUUID(),
              eventCoding: { code: 'claim-response' },
              response: { identifier: randomUUID(), code: 'ok' },
            },
          },
          { resource: { resourceType: 'ClaimResponse', outcome: 'queued' } },
        ],
      }),
    );
  it('maps a valid message', () => {
    const r = processInbound(msg());
    expect(r.status).toBe('MAPPED');
  });
  it('quarantines unparsable content', () => {
    expect(processInbound(Buffer.from('nope'))).toMatchObject({
      status: 'QUARANTINE',
      reason: 'UNPARSABLE',
    });
  });
  it('quarantines a structurally invalid message and never classifies it', () => {
    const r = processInbound(
      Buffer.from(
        JSON.stringify({
          resourceType: 'Bundle',
          type: 'collection',
          entry: [],
        }),
      ),
    );
    expect(r).toMatchObject({
      status: 'QUARANTINE',
      reason: 'STRUCTURE_INVALID',
    });
    expect((r as any).classified).toBeUndefined();
  });
  it('quarantines a PROFILE_INVALID message from the profile hook', () => {
    const r = processInbound(msg(), () => [
      { rule: 'synthetic-profile', section: 'MISS-01', path: '$' },
    ]);
    expect(r).toMatchObject({
      status: 'QUARANTINE',
      reason: 'PROFILE_INVALID',
    });
  });
});
