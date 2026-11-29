import * as fs from 'node:fs';
import * as path from 'node:path';

import { buildClaimRequest } from './fhir/builders/claim.builder';
import { buildPriorAuthorizationRequest } from './fhir/builders/prior-authorization.builder';
import { NPHIES_EVENTS } from './fhir/nphies-contract.v2_7';
import { NPHIES_CONTRACT_GROUPS } from './fhir/nphies-contract.v2_7';
import {
  NphiesInboundService,
  PROCESSED_INBOUND_EVENTS,
} from './messaging/nphies-inbound.service';
import { genericInboundBundle } from './test-support/reconciliation-fixtures';

/**
 * NPHIES spec 020, task T156 - out-of-scope guards that hold until OQ-SCOPE-01/02/03 and OQ-BEN-02 are answered (RD-10,
 * XCIX). Guards only: no APA, referral, newborn, batch or policy-discovery feature is built. Each guard has a FAILING CASE
 * (a negative control that shows the detector flags what it must flag), so a guard that silently stopped checking would be
 * caught. The earlier per-phase files (`pa-scope-guards.spec.ts`, `claims/claim-scope-guards.spec.ts`) stay.
 */
const NPHIES_DIR = __dirname;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) {
      if (name === 'test-support' || name === '__test-utils__') continue;
      out.push(...sourceFiles(p));
    } else if (
      name.endsWith('.ts') &&
      !/\.(spec|real-data\.spec)\.ts$/.test(name)
    ) {
      out.push(p);
    }
  }
  return out;
}
const NON_TEST = sourceFiles(NPHIES_DIR);
const withoutComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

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
const item = {
  sequence: 1,
  productOrService: { system: 'urn:synthetic:services', code: 'SVC-1' },
  quantity: 1,
  unitPrice: 100,
  factor: 1,
  tax: 15,
  net: 115,
  currency: 'SAR',
  careTeamSequence: [1],
  diagnosisSequence: [1],
  servicedStart: '2027-03-01',
};
const common = {
  environment: 'simulated' as const,
  claimType: 'PROFESSIONAL',
  senderLicence: 'SYNTH-PROVIDER-LICENCE',
  payerLicence: 'SYNTH-PAYER-LICENCE',
  sourceEndpoint: 'https://simulated.test/provider',
  destinationEndpoint: 'https://simulated.test/payer',
  identifier: { system: 'urn:ziyarati:simulated:claim-id', value: 'X-0001' },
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
  ids: GUIDS,
  timestamp: new Date('2027-03-01T08:00:00Z'),
};
const EXTRAS = {
  newborn: { birthWeight: 3200 },
  transfer: { from: 'Y' },
  referral: { to: 'X' },
  advancedAuthorization: true,
};

describe('Out-of-scope guards (T156): nothing for APA, referral, newborn, batch or policy discovery is built', () => {
  describe('an inbound Advanced Authorization is quarantined as an out-of-scope type', () => {
    it('is not on the list of processed inbound types, and neither are a fraud notification or a payer-directed request', () => {
      for (const t of [
        'advanced-authorization',
        'fraud-notification',
        'claim-request',
        'priorauth-request',
        'eligibility-request',
        'batch-request',
      ]) {
        expect(PROCESSED_INBOUND_EVENTS.has(t)).toBe(false);
      }
      expect([...PROCESSED_INBOUND_EVENTS].sort()).toEqual(
        [
          'claim-response',
          'communication-request',
          'payment-reconciliation',
          'priorauth-response',
        ].sort(),
      );
    });

    it('the dispatcher quarantines it and calls NO business owner (failing case: an owner call would fail this test)', async () => {
      const owner = () => ({
        applyInbound: jest.fn(async () => ({ result: 'APPLIED' })),
      });
      const claims = owner();
      const authorizations = owner();
      const communications = owner();
      const reconciliations = owner();
      const quarantine = { quarantine: jest.fn(async () => undefined) };
      const ds = {
        query: jest
          .fn()
          .mockResolvedValueOnce([{ id: 'evidence-1' }]) // the evidence of the kept message
          .mockResolvedValueOnce([]), // no quarantine item yet
      };
      const ledger = {
        recordInbound: jest.fn(async () => ({
          message: { id: 'msg-1' },
          created: true,
        })),
      };
      const service = new NphiesInboundService(
        ds as never,
        ledger as never,
        quarantine as never,
        claims as never,
        authorizations as never,
        communications as never,
        reconciliations as never,
        {} as never,
      );
      const m = genericInboundBundle({
        seed: 'apa',
        event: {
          value: 'advanced-authorization',
          section: 'x',
          status: 'UNRESOLVED',
        } as never,
        focusType: 'ClaimResponse',
      });
      const r = await service.dispatch('t', 'p', 'simulated', m.bytes);
      expect(r).toEqual({
        type: 'advanced-authorization',
        result: 'QUARANTINED',
      });
      for (const o of [claims, authorizations, communications, reconciliations])
        expect(o.applyInbound).not.toHaveBeenCalled();
      expect(quarantine.quarantine).toHaveBeenCalledWith(
        't',
        'p',
        'evidence-1',
        'PROFILE_INVALID',
        'OUT_OF_SCOPE_TYPE:advanced-authorization',
      );
    });
  });

  describe('the PA and Claim builders emit no newborn, transfer or referral extension', () => {
    it('extra input changes not one byte of either message, and no such word is in the output', () => {
      const pa = { ...common, items: [item] };
      const claim = {
        ...common,
        episodeIdentifier: {
          system: 'urn:ziyarati:simulated:claim-id',
          value: 'EP-1',
        },
        patientInvoiceSystem: 'urn:ziyarati:simulated:claim-id',
        items: [
          { ...item, patientInvoiceIdentifier: 'PINV-1', patientShare: 0 },
        ],
      };
      const plainPa = buildPriorAuthorizationRequest(pa as never);
      const plainClaim = buildClaimRequest(claim as never);
      expect(
        buildPriorAuthorizationRequest({
          ...pa,
          ...EXTRAS,
        } as never).bytes.equals(plainPa.bytes),
      ).toBe(true);
      expect(
        buildClaimRequest({ ...claim, ...EXTRAS } as never).bytes.equals(
          plainClaim.bytes,
        ),
      ).toBe(true);
      for (const b of [plainPa, plainClaim]) {
        expect(b.bytes.toString('utf8')).not.toMatch(
          /newborn|transfer|referral|advanced/i,
        );
      }
    });
  });

  describe('no batch bundle can be built', () => {
    it('there is no batch source file, event, Task code or Bundle type', () => {
      expect(NON_TEST.filter((f) => /batch/i.test(path.basename(f)))).toEqual(
        [],
      );
      const values = Object.values(NPHIES_CONTRACT_GROUPS).flatMap((g) =>
        'value' in g && typeof (g as { section?: unknown }).section === 'string'
          ? [g as { value: string | null }]
          : Object.values(g as Record<string, { value: string | null }>),
      );
      expect(values.filter((e) => /batch/i.test(String(e.value)))).toEqual([]);
      expect(String(NPHIES_EVENTS.CLAIM_REQUEST.value)).not.toMatch(/batch/);
      const built = buildPriorAuthorizationRequest({
        ...common,
        items: [item],
      } as never);
      expect(JSON.parse(built.bytes.toString('utf8')).type).toBe('message');
    });
  });

  describe('no HIDP or policy-discovery call exists', () => {
    const FORBIDDEN =
      /\bhidp\b|policy[-_ ]?discovery|\.well-known|openid-configuration|\/oauth2?\//i;
    const offenders = (text: string): boolean =>
      FORBIDDEN.test(withoutComments(text));

    it('no non-test NPHIES source names one (failing case below proves the detector)', () => {
      expect(
        NON_TEST.filter((f) => offenders(fs.readFileSync(f, 'utf8'))).map((f) =>
          path.relative(NPHIES_DIR, f),
        ),
      ).toEqual([]);
    });

    it('the detector flags a real violation and ignores a comment', () => {
      expect(
        offenders("const u = baseUrl + '/.well-known/openid-configuration';"),
      ).toBe(true);
      expect(
        offenders(
          'await fetch(HIDP_URL, { policy-discovery })'.replace(
            'HIDP_URL',
            'hidp',
          ),
        ),
      ).toBe(true);
      expect(offenders('// HIDP policy discovery is not built')).toBe(false);
    });

    it('the gateway interface has no operation but transmit (and its pre-flight)', () => {
      const text = withoutComments(
        fs.readFileSync(
          path.join(
            NPHIES_DIR,
            'transport',
            'nphies-gateway.provider.interface.ts',
          ),
          'utf8',
        ),
      );
      const start = text.indexOf('export interface NphiesGatewayProvider');
      const block = text.slice(start, text.indexOf('\n}', start));
      const members = [
        ...block.matchAll(/^ {2}(?:readonly )?([a-zA-Z]+)[?(:]/gm),
      ].map((m) => m[1]);
      expect(members.sort()).toEqual([
        'assertReady',
        'environment',
        'transmit',
      ]);
    });
  });
});
