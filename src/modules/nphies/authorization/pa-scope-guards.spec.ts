import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ContractUnavailableError,
  NPHIES_CLAIM_ELEMENTS,
  NPHIES_CLAIM_TYPES,
  NPHIES_EVENTS,
  NPHIES_TASK_ELEMENTS,
  usable,
  ContractEntry,
} from '../fhir/nphies-contract.v2_7';
import { buildPriorAuthorizationRequest } from '../fhir/builders/prior-authorization.builder';
import { buildTaskRequest } from '../fhir/builders/task.builder';
import { NphiesAuthorizationController as AuthorizationController } from './authorization.controller';
import { AuthorizationService } from './authorization.service';
import { CreateAuthorizationDto } from './dto/authorization.dto';

/**
 * Phase 4 tripwires (T115, T116, T117). They prove that what is still blocked stays OUT of the prior-authorization
 * code until the owning answer arrives, and that the simulator-only literals can never reach OBA or production.
 *
 * - T115 is blocked on T095 (MISS-01, OQ-FHIR-04, OQ-TRM-03).
 * - T116 (APA) and T117 (referral, newborn, prescription verification) are blocked on T008 (OQ-SCOPE-01/02).
 *
 * This file is NOT the T156 guard (that one also covers the batch builder, the HIDP call and the quarantine of an inbound
 * APA through T145). It is the Phase 4 part of the same rule, and it does not complete T156.
 */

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

const paInput = (environment: 'simulated' | 'oba' | 'production') =>
  ({
    environment,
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
        quantity: 1,
        unitPrice: 100,
        factor: 1,
        tax: 15,
        net: 115,
        currency: 'SAR',
        careTeamSequence: [1],
        diagnosisSequence: [1],
      },
    ],
    ids: GUIDS,
    timestamp: new Date('2026-03-01T08:00:00Z'),
  }) as never;

const entriesOf = (group: Record<string, ContractEntry>): ContractEntry[] =>
  Object.values(group);

describe('Phase 4 blocked-work tripwires (T115, T116, T117)', () => {
  describe('T115: every NPHIES literal the PA builder uses is still unresolved and simulated-only', () => {
    const used: Array<[string, ContractEntry]> = [
      ['NPHIES_EVENTS.PRIORAUTH_REQUEST', NPHIES_EVENTS.PRIORAUTH_REQUEST],
      ...Object.entries(NPHIES_CLAIM_TYPES).map(
        ([k, v]) => [`NPHIES_CLAIM_TYPES.${k}`, v] as [string, ContractEntry],
      ),
      ...Object.entries(NPHIES_CLAIM_ELEMENTS).map(
        ([k, v]) =>
          [`NPHIES_CLAIM_ELEMENTS.${k}`, v] as [string, ContractEntry],
      ),
      ...Object.entries(NPHIES_TASK_ELEMENTS).map(
        ([k, v]) => [`NPHIES_TASK_ELEMENTS.${k}`, v] as [string, ContractEntry],
      ),
    ];

    it('lists the entries T095 must confirm (so the unblock list cannot silently shrink)', () => {
      expect(used.length).toBeGreaterThanOrEqual(10);
      expect(entriesOf(NPHIES_CLAIM_TYPES).map((e) => e.value)).toEqual([
        'professional',
        'oral',
        'vision',
      ]);
    });

    // The only entry here that V2.7 itself prints: `related.claim` relationship `prior` (restatement, §7.2).
    const PRINTED_IN_V2_7 = ['NPHIES_CLAIM_ELEMENTS.RELATED_CLAIM_PRIOR'];

    it('the only confirmed entry the PA path uses is the one V2.7 prints', () => {
      expect(
        used
          .filter(([, e]) => e.status === 'CONFIRMED_IN_V2_7')
          .map(([n]) => n),
      ).toEqual(PRINTED_IN_V2_7);
    });

    it.each(used.filter(([n]) => !PRINTED_IN_V2_7.includes(n)))(
      '%s is not CONFIRMED and is refused for oba and production',
      (_name, entry) => {
        // If this fails because T095 confirmed the entry from a written answer, T115 must be re-run and this
        // expectation updated in the same change, with the register row cited.
        expect(entry.status).not.toBe('CONFIRMED_IN_V2_7');
        expect(() => usable(entry, 'oba')).toThrow(ContractUnavailableError);
        expect(() => usable(entry, 'production')).toThrow(
          ContractUnavailableError,
        );
      },
    );

    it('the PA builder builds in simulated and is refused in oba and production', () => {
      expect(() =>
        buildPriorAuthorizationRequest(paInput('simulated')),
      ).not.toThrow();
      expect(() => buildPriorAuthorizationRequest(paInput('oba'))).toThrow(
        ContractUnavailableError,
      );
      expect(() =>
        buildPriorAuthorizationRequest(paInput('production')),
      ).toThrow(ContractUnavailableError);
    });

    it('the Task builder is refused in oba and production', () => {
      for (const environment of ['oba', 'production'] as const) {
        expect(() =>
          buildTaskRequest({
            environment,
            code: 'cancel' as const,
            senderLicence: 'S',
            payerLicence: 'P',
            sourceEndpoint: 'https://simulated.test/provider',
            destinationEndpoint: 'https://simulated.test/payer',
            focusIdentifier: { system: 'urn:x', value: 'PA-1' },
            ids: {
              bundleId: GUIDS.bundleId,
              messageHeaderId: GUIDS.messageHeaderId,
              taskId: GUIDS.claimId,
            },
            timestamp: new Date('2026-03-01T08:00:00Z'),
          }),
        ).toThrow(ContractUnavailableError);
      }
    });
  });

  describe('T116 and T117: no APA, referral, newborn, transfer or prescription-verification flow exists', () => {
    const BLOCKED = /apa|advanced|referral|transfer|newborn|prescription/i;

    it('the PA builder ignores any out-of-scope input and emits no extension', () => {
      const plain = buildPriorAuthorizationRequest(paInput('simulated'));
      const withExtras = buildPriorAuthorizationRequest({
        ...(paInput('simulated') as object),
        newborn: { birthWeight: 3200 },
        referral: { to: 'X' },
        transfer: { from: 'Y' },
        advancedAuthorization: true,
        prescriptionVerification: true,
      } as never);
      expect(withExtras.bytes.equals(plain.bytes)).toBe(true);
      const text = plain.bytes.toString('utf8');
      expect(text).not.toMatch(BLOCKED);
      const claim = JSON.parse(text).entry.find(
        (e: any) => e.resource.resourceType === 'Claim',
      ).resource;
      expect(claim.extension).toBeUndefined();
      expect(claim.related).toBeUndefined();
    });

    it('the service and the controller expose no APA, referral, newborn or prescription operation', () => {
      const methods = [
        ...Object.getOwnPropertyNames(AuthorizationService.prototype),
        ...Object.getOwnPropertyNames(AuthorizationController.prototype),
      ];
      expect(methods.filter((m) => BLOCKED.test(m))).toEqual([]);
      const routes = Object.getOwnPropertyNames(
        AuthorizationController.prototype,
      )
        .filter((m) => m !== 'constructor')
        .map((m) =>
          Reflect.getMetadata(
            'path',
            (AuthorizationController.prototype as any)[m],
          ),
        )
        .filter((p) => p !== undefined);
      expect(routes.sort()).toEqual(
        ['/', '/', ':id', ':id/cancel', ':id/restate', ':id/submit'].sort(),
      );
    });

    it('the create DTO rejects out-of-scope fields (global whitelist + forbidNonWhitelisted)', async () => {
      const uuid = '99999999-9999-4999-8999-999999999999';
      const body = {
        customerId: uuid,
        coverageId: uuid,
        claimType: 'PROFESSIONAL',
        items: [{ codeId: uuid, quantity: 1, unitPrice: 10 }],
      };
      const ok = plainToInstance(CreateAuthorizationDto, body);
      expect(
        await validate(ok, { whitelist: true, forbidNonWhitelisted: true }),
      ).toEqual([]);
      for (const extra of [
        { newborn: true },
        { referral: { to: 'x' } },
        { transfer: true },
        { advancedAuthorization: true },
        { prescriptionVerification: true },
      ]) {
        const bad = plainToInstance(CreateAuthorizationDto, {
          ...body,
          ...extra,
        });
        const errors = await validate(bad, {
          whitelist: true,
          forbidNonWhitelisted: true,
        });
        expect(errors.length).toBeGreaterThan(0);
      }
    });
  });
});
