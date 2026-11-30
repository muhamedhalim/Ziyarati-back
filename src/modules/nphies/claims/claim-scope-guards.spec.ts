import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ContractUnavailableError,
  NPHIES_CLAIM_ELEMENTS,
  NPHIES_EMERGENCY,
  usable,
  ContractEntry,
} from '../fhir/nphies-contract.v2_7';
import {
  ClaimRequestInput,
  buildClaimRequest,
} from '../fhir/builders/claim.builder';
import { NphiesClaimController } from './claim.controller';
import { ClaimService } from './claim.service';
import { CreateClaimDto, FollowUpClaimDto } from './dto/claim.dto';

/**
 * Phase 5 tripwires (T131, T132, T134, T135, T136, T137..T141). They prove that what is still blocked stays OUT of the
 * claim code until the owning answer arrives, and that the simulator-only literals never reach OBA or production.
 * This is the Phase 5 part of the rule; it does not complete T156.
 *
 * - T131 is blocked on T095; T132 and T134 on MISS-02; T135 on MISS-11; T136 on OQ-PLN-10 and MISS-11;
 *   newborn, referral, transfer, APA and prescription flows on T008 (OQ-SCOPE-01/02); T137..T141 on G-LXXXI (T015).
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

const claimInput = (
  environment: 'simulated' | 'oba' | 'production' = 'simulated',
  over: Partial<ClaimRequestInput> = {},
): ClaimRequestInput => ({
  environment,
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
      quantity: 1,
      unitPrice: 100,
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
  ],
  ids: GUIDS,
  timestamp: new Date('2027-03-01T08:00:00Z'),
  ...over,
});

const entriesOf = (group: Record<string, ContractEntry>): ContractEntry[] =>
  Object.values(group);

describe('Phase 5 blocked-work tripwires (claims)', () => {
  describe('every NPHIES literal the Claim builder uses stays simulator-only', () => {
    // Printed in V2.7 itself: the relationship `prior` (§7.2) and the EMER class of §9.19. `EMR` left this set on
    // 2026-11-30: nphies-fs#1.0.0 defines the code as `emr` (EXT-15, OQ-TRM-05), so it is UNRESOLVED until NPHIES answers.
    const PRINTED = new Set<ContractEntry>([
      NPHIES_CLAIM_ELEMENTS.RELATED_CLAIM_PRIOR,
      NPHIES_EMERGENCY.ENCOUNTER_CLASS_EMER,
    ]);
    const used: Array<[string, ContractEntry]> = [
      ...Object.entries(NPHIES_CLAIM_ELEMENTS).map(
        ([k, v]) =>
          [`NPHIES_CLAIM_ELEMENTS.${k}`, v] as [string, ContractEntry],
      ),
      ...Object.entries(NPHIES_EMERGENCY).map(
        ([k, v]) => [`NPHIES_EMERGENCY.${k}`, v] as [string, ContractEntry],
      ),
    ];

    it.each(used.filter(([, e]) => !PRINTED.has(e)))(
      '%s is not CONFIRMED and is refused for oba and production',
      (_name, entry) => {
        // If this fails because T095 / MISS-02 confirmed the entry from a written answer, re-run T131 and update this
        // expectation in the same change, citing the register row.
        expect(entry.status).not.toBe('CONFIRMED_IN_V2_7');
        expect(() => usable(entry, 'oba')).toThrow(ContractUnavailableError);
        expect(() => usable(entry, 'production')).toThrow(
          ContractUnavailableError,
        );
      },
    );

    it('the Claim builder builds in simulated and is refused in oba and production', () => {
      expect(() => buildClaimRequest(claimInput('simulated'))).not.toThrow();
      expect(() => buildClaimRequest(claimInput('oba'))).toThrow(
        ContractUnavailableError,
      );
      expect(() => buildClaimRequest(claimInput('production'))).toThrow(
        ContractUnavailableError,
      );
    });

    it('the registry still lists the entries to confirm (the unblock list cannot silently shrink)', () => {
      expect(entriesOf(NPHIES_CLAIM_ELEMENTS).length).toBeGreaterThanOrEqual(5);
    });
  });

  describe('no newborn, referral, transfer, APA or prescription flow exists', () => {
    const BLOCKED =
      /apa|advanced|referral|transfer|newborn|prescription|resubmi|correct|batch|poll|payment.?notice/i;

    it('the builder ignores out-of-scope input and emits no extension or related claim for it', () => {
      const plain = buildClaimRequest(claimInput());
      const withExtras = buildClaimRequest({
        ...claimInput(),
        newborn: { birthWeight: 3200 },
        referral: { to: 'X' },
        transfer: { from: 'Y' },
        advancedAuthorization: true,
        prescriptionVerification: true,
        resubmission: true,
        batch: true,
      } as never);
      expect(withExtras.bytes.equals(plain.bytes)).toBe(true);
      const text = plain.bytes.toString('utf8');
      expect(text).not.toMatch(
        /newborn|referral|transfer|advanced|prescription|resubmission|batch/i,
      );
      const claim = JSON.parse(text).entry.find(
        (e: any) => e.resource.resourceType === 'Claim',
      ).resource;
      // The only claim-level extension is the episode identifier; no related claim without a follow-up.
      expect((claim.extension ?? []).length).toBe(1);
      expect(claim.related).toBeUndefined();
    });

    it('the builder refuses coded emergency fields (T134) and a non-Professional emergency', () => {
      const emergency = {
        encounterStart: '2027-03-01T08:00:00Z',
        triageDate: '2027-03-01T08:05:00Z',
        emergencyServiceStart: '2027-03-01T08:10:00Z',
      };
      expect(() =>
        buildClaimRequest(
          claimInput('simulated', {
            emergency: { ...emergency, codedFields: { triage: 'X' } },
          }),
        ),
      ).toThrow();
      expect(() =>
        buildClaimRequest(
          claimInput('simulated', { claimType: 'DENTAL', emergency }),
        ),
      ).toThrow();
    });

    it('the service and controller expose no blocked operation', () => {
      const methods = [
        ...Object.getOwnPropertyNames(ClaimService.prototype),
        ...Object.getOwnPropertyNames(NphiesClaimController.prototype),
      ];
      expect(methods.filter((m) => BLOCKED.test(m))).toEqual([]);
      const routes = Object.getOwnPropertyNames(NphiesClaimController.prototype)
        .filter((m) => m !== 'constructor')
        .map((m) =>
          Reflect.getMetadata(
            'path',
            (NphiesClaimController.prototype as any)[m],
          ),
        )
        .filter((p) => p !== undefined);
      expect(routes.sort()).toEqual(
        [
          '/',
          '/',
          ':id',
          ':id/cancel',
          ':id/follow-up',
          ':id/status-check',
          ':id/submit',
        ].sort(),
      );
    });

    it('the DTOs reject out-of-scope, money, status, tenant, environment and attestation fields', async () => {
      const uuid = '99999999-9999-4999-8999-999999999999';
      const opts = { whitelist: true, forbidNonWhitelisted: true };
      const body = {
        appointmentId: uuid,
        coverageId: uuid,
        claimType: 'PROFESSIONAL',
      };
      expect(
        await validate(plainToInstance(CreateClaimDto, body), opts),
      ).toEqual([]);
      for (const extra of [
        { newborn: true },
        { referral: { to: 'x' } },
        { transfer: true },
        { advancedAuthorization: true },
        { prescriptionVerification: true },
        { resubmission: true },
        { correction: true },
        { invoiceId: uuid },
        { patientShare: 10 },
        { patientShareCollected: 10 },
        { net: 5 },
        { status: 'ACCEPTED' },
        { tenantId: uuid },
        { environment: 'production' },
        { attestation: true },
        { emergency: { encounterStart: 'x', triageCode: 'T1' } },
      ]) {
        const bad = await validate(
          plainToInstance(CreateClaimDto, { ...body, ...extra }),
          opts,
        );
        expect(bad.length).toBeGreaterThan(0);
      }
      const follow = plainToInstance(FollowUpClaimDto, {
        appointmentServiceIds: [uuid],
        newborn: true,
      });
      expect((await validate(follow, opts)).length).toBeGreaterThan(0);
    });
  });
});
