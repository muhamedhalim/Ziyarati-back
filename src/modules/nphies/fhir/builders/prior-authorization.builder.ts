import { toCents } from '../../../../common/utils/money.util';
import { randomUUID } from 'node:crypto';

import {
  ClaimType,
  assertClaimTypeAllowed,
  claimTypeLiteral,
} from '../claim-types';
import {
  ContractEnvironment,
  NPHIES_CLAIM_ELEMENTS,
  NPHIES_EVENTS,
  NPHIES_IDENTIFIER_SYSTEMS,
  usable,
} from '../nphies-contract.v2_7';
import {
  FhirCoding,
  SerializationError,
  codeableConcept,
  completeDate,
  dateTimeWithZone,
  identifier,
  money,
} from '../serialization';
import {
  BuiltMessage,
  FhirResource,
  buildMessageBundle,
} from './message-bundle.builder';
import {
  buildCoverage,
  buildEncounter,
  buildOrganization,
  buildPatient,
  buildPractitioner,
} from './referenced-resources.builder';

/**
 * Structural prior-authorization builder (spec 020, task T105; V2.7 §7.2, §7.3.1, §9.3, §9.8; TXN-CHK005).
 *
 * "Structural" means only what V2.7 or core FHIR R4 fixes is emitted: `Claim.use = authorization`, the type, the
 * references between the resources, the identifiers, the items with their amounts, the care team, the diagnoses and
 * the supporting information the caller passes, the restatement link and the stable `preAuthRef`. Profile-specific
 * elements (`meta.profile`, extensions, NPHIES terminology) are NOT emitted: they come with the Profiles Excel and the
 * code files (MISS-01, MISS-02; task T115). Every code that V2.7 does not print comes from the contract registry, so
 * outside `simulated` the builder is refused while the event code is `UNRESOLVED` (quickstart Q15).
 *
 * Pure: no I/O and no logging. The input is a frozen snapshot. Institutional and Pharmacy are refused first (T104).
 * The bundle is checked by the outbound validator (T076) when the ledger persists it.
 */

export interface PaItemInput {
  sequence: number;
  /** The service code and the code system URL it belongs to (a row of the imported code list). */
  productOrService: { system: string; code: string };
  quantity: number;
  unitPrice: number;
  factor: number;
  tax: number;
  /** (quantity x unitPrice) x factor + tax, already computed by the caller. */
  net: number;
  currency: string;
  /** YYYY-MM-DD: the date of a service ALREADY provided (V2.7 §7.3.1 puts it in the item's service period start). */
  servicedStart?: string | null;
  careTeamSequence?: number[];
  diagnosisSequence?: number[];
  informationSequence?: number[];
}

export interface PaDiagnosisInput {
  sequence: number;
  system: string;
  code: string;
  /** Diagnosis type; the code list is PENDING MISS-02, so it is optional and passed through as given. */
  type?: { system: string; code: string };
}

export interface PaCareTeamInput {
  sequence: number;
  /** The practitioner's licence identifier. */
  practitioner: { system: string; value: string };
}

export interface PaSupportingInfoInput {
  sequence: number;
  /** Category list PENDING MISS-02: passed through as given. */
  category: { system: string; code: string };
  valueString?: string;
  valueBoolean?: boolean;
}

export interface PriorAuthorizationInput {
  environment: ContractEnvironment;
  claimType: ClaimType | string;
  senderLicence: string;
  payerLicence: string;
  sourceEndpoint: string;
  destinationEndpoint: string;
  /** `Claim.identifier`: unique per tenant and environment (V2.7 §6.7). */
  identifier: { system: string; value: string };
  /** With a time zone. Defaults to the message timestamp. */
  created?: string;
  patient: { identifierValue: string; birthDate?: string };
  coverage: { memberId: string };
  /** Optional; a class code is PENDING MISS-02, so the service passes the registry candidate in `simulated` only. */
  encounter?: { classCode: string; classSystem: string; periodStart: string };
  careTeam?: PaCareTeamInput[];
  diagnoses?: PaDiagnosisInput[];
  supportingInfo?: PaSupportingInfoInput[];
  items: PaItemInput[];
  /** A restatement: the Claim.identifier of the version it restates (`related.claim`, relationship `prior`). */
  restates?: { system: string; value: string };
  /** `ClaimResponse.preAuthRef` of the original; stable across restatements (V2.7 §7.3.1). */
  preAuthRef?: string;
  /** Deterministic ids so a retried idempotency key rebuilds the same message. All GUIDs. */
  ids?: {
    bundleId?: string;
    messageHeaderId?: string;
    claimId?: string;
    patientId?: string;
    providerId?: string;
    insurerId?: string;
    coverageId?: string;
    encounterId?: string;
    practitionerIds?: string[];
  };
  timestamp?: Date;
}

const urn = (id: string): string => `urn:uuid:${id}`;

function assertSequences(label: string, list: Array<{ sequence: number }>) {
  const seen = new Set<number>();
  for (const x of list) {
    if (!Number.isInteger(x.sequence) || x.sequence < 1) {
      throw new SerializationError(label, 'a sequence is a positive integer');
    }
    if (seen.has(x.sequence)) {
      throw new SerializationError(label, `duplicate sequence ${x.sequence}`);
    }
    seen.add(x.sequence);
  }
}

export function buildPriorAuthorizationRequest(
  input: PriorAuthorizationInput,
): BuiltMessage {
  const claimType = assertClaimTypeAllowed(input.claimType);
  const typeLiteral = claimTypeLiteral(claimType, input.environment);

  if (!input.items || input.items.length === 0) {
    throw new SerializationError(
      'item',
      'a prior authorization needs at least one service',
    );
  }
  assertSequences('item', input.items);
  assertSequences('careTeam', input.careTeam ?? []);
  assertSequences('diagnosis', input.diagnoses ?? []);
  assertSequences('supportingInfo', input.supportingInfo ?? []);
  if (input.preAuthRef !== undefined && !input.preAuthRef.trim()) {
    throw new SerializationError(
      'preAuthRef',
      'an empty reference is not sent',
    );
  }
  if (input.restates && !input.preAuthRef) {
    // The reference is stable across restatements: a restatement of an authorization the payer answered carries it.
    // A restatement of an answer that had none is not possible (a restatement needs an ADJUDICATED original).
    throw new SerializationError(
      'preAuthRef',
      'a restatement carries the preAuthRef of the original (V2.7 §7.3.1)',
    );
  }

  const ids = {
    claimId: input.ids?.claimId ?? randomUUID(),
    patientId: input.ids?.patientId ?? randomUUID(),
    providerId: input.ids?.providerId ?? randomUUID(),
    insurerId: input.ids?.insurerId ?? randomUUID(),
    coverageId: input.ids?.coverageId ?? randomUUID(),
    encounterId: input.ids?.encounterId ?? randomUUID(),
    practitionerIds: (input.careTeam ?? []).map(
      (_, i) => input.ids?.practitionerIds?.[i] ?? randomUUID(),
    ),
  };

  const providerSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PROVIDER_LICENSE,
    input.environment,
  );
  const payerSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PAYER_LICENSE,
    input.environment,
  );
  const patientSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.PATIENT_IDENTIFIER,
    input.environment,
  );
  const memberSystem = usable(
    NPHIES_IDENTIFIER_SYSTEMS.COVERAGE_MEMBER_ID,
    input.environment,
  );
  const typeSystem = usable(
    NPHIES_CLAIM_ELEMENTS.CLAIM_TYPE_SYSTEM,
    input.environment,
  );
  const prioritySystem = usable(
    NPHIES_CLAIM_ELEMENTS.PROCESS_PRIORITY_SYSTEM,
    input.environment,
  );
  const priorityNormal = usable(
    NPHIES_CLAIM_ELEMENTS.PROCESS_PRIORITY_NORMAL,
    input.environment,
  );

  const provider = buildOrganization({
    id: ids.providerId,
    identifiers: [identifier(providerSystem, input.senderLicence)],
  });
  const insurer = buildOrganization({
    id: ids.insurerId,
    identifiers: [identifier(payerSystem, input.payerLicence)],
  });
  const patient = buildPatient({
    id: ids.patientId,
    identifiers: [identifier(patientSystem, input.patient.identifierValue)],
    birthDate: input.patient.birthDate,
  });
  const coverage = buildCoverage({
    id: ids.coverageId,
    identifiers: [identifier(memberSystem, input.coverage.memberId)],
    beneficiaryRef: urn(ids.patientId),
    payorRef: urn(ids.insurerId),
    status: 'active',
  });
  const resources: FhirResource[] = [provider, insurer, patient, coverage];

  let encounterRef: string | undefined;
  if (input.encounter) {
    resources.push(
      buildEncounter({
        id: ids.encounterId,
        status: 'finished',
        classCode: input.encounter.classCode,
        classSystem: input.encounter.classSystem,
        patientRef: urn(ids.patientId),
        periodStart: input.encounter.periodStart,
      }),
    );
    encounterRef = urn(ids.encounterId);
  }

  (input.careTeam ?? []).forEach((member, i) => {
    resources.push(
      buildPractitioner({
        id: ids.practitionerIds[i],
        identifiers: [
          identifier(member.practitioner.system, member.practitioner.value),
        ],
      }),
    );
  });

  const timestamp = input.timestamp ?? new Date();
  const currencies = new Set(input.items.map((i) => i.currency));
  if (currencies.size !== 1) {
    throw new SerializationError(
      'currency',
      'all items of one authorization use one currency',
    );
  }
  const [currency] = [...currencies];
  const totalCents = input.items.reduce((s, i) => s + toCents(i.net), 0);

  const items = input.items.map((i) => ({
    sequence: i.sequence,
    ...(i.careTeamSequence?.length
      ? { careTeamSequence: i.careTeamSequence }
      : {}),
    ...(i.diagnosisSequence?.length
      ? { diagnosisSequence: i.diagnosisSequence }
      : {}),
    ...(i.informationSequence?.length
      ? { informationSequence: i.informationSequence }
      : {}),
    productOrService: codeableConcept([
      { system: i.productOrService.system, code: i.productOrService.code },
    ]),
    ...(i.servicedStart
      ? { servicedPeriod: { start: completeDate(i.servicedStart) } }
      : {}),
    ...(encounterRef ? { encounter: [{ reference: encounterRef }] } : {}),
    quantity: { value: i.quantity },
    unitPrice: money(i.unitPrice, i.currency),
    factor: i.factor,
    // `net` already includes the tax (V2.7 §3.5). A separate tax element is an NPHIES extension (MISS-01): not emitted.
    net: money(i.net, i.currency),
  }));

  const claim: FhirResource = {
    resourceType: 'Claim',
    id: ids.claimId,
    identifier: [identifier(input.identifier.system, input.identifier.value)],
    status: 'active',
    type: codeableConcept([{ system: typeSystem, code: typeLiteral }]),
    use: 'authorization',
    patient: { reference: urn(ids.patientId) },
    created: dateTimeWithZone(input.created ?? timestamp.toISOString()),
    insurer: { reference: urn(ids.insurerId) },
    provider: { reference: urn(ids.providerId) },
    priority: codeableConcept([
      { system: prioritySystem, code: priorityNormal } as FhirCoding,
    ]),
    ...(input.restates
      ? {
          related: [
            {
              claim: {
                identifier: identifier(
                  input.restates.system,
                  input.restates.value,
                ),
              },
              relationship: codeableConcept([
                {
                  system: usable(
                    NPHIES_CLAIM_ELEMENTS.RELATED_CLAIM_RELATIONSHIP_SYSTEM,
                    input.environment,
                  ),
                  code: usable(
                    NPHIES_CLAIM_ELEMENTS.RELATED_CLAIM_PRIOR,
                    input.environment,
                  ),
                },
              ]),
            },
          ],
        }
      : {}),
    ...(input.careTeam?.length
      ? {
          careTeam: input.careTeam.map((m, i) => ({
            sequence: m.sequence,
            provider: { reference: urn(ids.practitionerIds[i]) },
          })),
        }
      : {}),
    ...(input.supportingInfo?.length
      ? {
          supportingInfo: input.supportingInfo.map((s) => ({
            sequence: s.sequence,
            category: codeableConcept([
              { system: s.category.system, code: s.category.code },
            ]),
            ...(s.valueString !== undefined
              ? { valueString: s.valueString }
              : {}),
            ...(s.valueBoolean !== undefined
              ? { valueBoolean: s.valueBoolean }
              : {}),
          })),
        }
      : {}),
    ...(input.diagnoses?.length
      ? {
          diagnosis: input.diagnoses.map((d) => ({
            sequence: d.sequence,
            diagnosisCodeableConcept: codeableConcept([
              { system: d.system, code: d.code },
            ]),
            ...(d.type
              ? {
                  type: [
                    codeableConcept([
                      { system: d.type.system, code: d.type.code },
                    ]),
                  ],
                }
              : {}),
          })),
        }
      : {}),
    insurance: [
      {
        sequence: 1,
        focal: true,
        coverage: { reference: urn(ids.coverageId) },
        ...(input.preAuthRef ? { preAuthRef: [input.preAuthRef] } : {}),
      },
    ],
    item: items,
    total: money(totalCents / 100, currency),
  };

  return buildMessageBundle({
    environment: input.environment,
    event: NPHIES_EVENTS.PRIORAUTH_REQUEST,
    senderLicence: input.senderLicence,
    destinationLicence: input.payerLicence,
    sourceEndpoint: input.sourceEndpoint,
    destinationEndpoint: input.destinationEndpoint,
    focus: claim,
    resources,
    bundleId: input.ids?.bundleId,
    messageHeaderId: input.ids?.messageHeaderId,
    timestamp,
  });
}
