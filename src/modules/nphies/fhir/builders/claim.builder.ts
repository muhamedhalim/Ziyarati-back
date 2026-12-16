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
  NPHIES_EMERGENCY,
  NPHIES_EVENTS,
  NPHIES_EXTENSIONS,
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
  PaCareTeamInput,
  PaDiagnosisInput,
  PaItemInput,
  PaSupportingInfoInput,
} from './prior-authorization.builder';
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
 * Structural Claim builder (spec 020, tasks T120 and the builder part of T133; V2.7 §6.3.12, §7.4.1, §7.4.2.1-7.4.2.2, §9.19).
 *
 * "Structural" means only what V2.7 or core FHIR R4 fixes is emitted, as in the prior-authorization builder: `Claim.use =
 * claim`, the references, the items with their amounts, the care team, the diagnoses, `insurance.preAuthRef[]`, and the
 * claim extensions V2.7 makes mandatory:
 *
 *  - `extension-episode` at Claim level (§7.4.2.1);
 *  - the patient-invoice extension on EVERY item (§7.4.2.2);
 *  - `extension-patientShare` on every item = the amount RECORDED AS COLLECTED on the linked patient invoice, zero when
 *    none is recorded. The caller passes the number; this builder never estimates it;
 *  - `Claim.accident` when the snapshot carries accident details (§6.3.12);
 *  - an emergency encounter exactly as decision D-EMER-01 states it (§9.19): Professional only, `Claim.subType` EMR,
 *    `Encounter.class` EMER, and the period, triage date and emergency service start to the second (minutes required,
 *    seconds default to zero). No coded emergency field exists yet (T134): passing one is refused, never ignored.
 *
 * Every URL and system that V2.7 does not print comes from the contract registry (candidates, simulated only), so outside
 * `simulated` the builder is refused. Pure: no I/O, no logging.
 */

export interface ClaimItemInput extends PaItemInput {
  /** The identifier of the patient invoice of this line (extension-patientInvoice, mandatory per item). */
  patientInvoiceIdentifier: string;
  /** The amount COLLECTED from the patient for this line; 0 when none is recorded. Never an estimate. */
  patientShare: number;
}

export interface ClaimAccidentInput {
  /** WPA = work-related, MVA = road traffic accident (§6.3.12). */
  type: 'WPA' | 'MVA';
  /** YYYY-MM-DD. */
  date: string;
}

export interface ClaimEmergencyInput {
  /** `YYYY-MM-DDTHH:mm[:ss]` plus a zone. Minutes are required; seconds default to zero. */
  encounterStart: string;
  triageDate: string;
  emergencyServiceStart: string;
  /** Coded emergency fields wait for the official ValueSets (T134): any value here is refused. */
  codedFields?: unknown;
}

export interface ClaimRequestInput {
  environment: ContractEnvironment;
  claimType: ClaimType | string;
  senderLicence: string;
  payerLicence: string;
  sourceEndpoint: string;
  destinationEndpoint: string;
  /** `Claim.identifier`, unique per tenant and environment (§6.7). */
  identifier: { system: string; value: string };
  /** `extension-episode`: reused by the follow-up claims of the same episode (§7.4.1). */
  episodeIdentifier: { system: string; value: string };
  /** The identifier system of the patient-invoice extension value. */
  patientInvoiceSystem: string;
  created?: string;
  patient: { identifierValue: string; birthDate?: string };
  coverage: { memberId: string };
  /** An ordinary (ambulatory) encounter; ignored when `emergency` is given. */
  encounter?: { classCode: string; classSystem: string; periodStart: string };
  careTeam?: PaCareTeamInput[];
  diagnoses?: PaDiagnosisInput[];
  supportingInfo?: PaSupportingInfoInput[];
  items: ClaimItemInput[];
  /** `Claim.insurance.preAuthRef[]`: many authorizations per claim (§3.5). */
  preAuthRefs?: string[];
  accident?: ClaimAccidentInput;
  emergency?: ClaimEmergencyInput;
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

const EMERGENCY_INSTANT =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** Minutes are required, seconds default to zero, a zone is required (V2.7 §9.19 note). */
export function emergencyInstant(label: string, value: string): string {
  const m = EMERGENCY_INSTANT.exec(String(value ?? ''));
  if (!m) {
    throw new SerializationError(
      label,
      'a date-time with minutes and a time zone is required',
    );
  }
  return dateTimeWithZone(`${m[1]}${m[2] ?? ':00'}${m[3]}`);
}

export function buildClaimRequest(input: ClaimRequestInput): BuiltMessage {
  const claimType = assertClaimTypeAllowed(input.claimType);
  const typeLiteral = claimTypeLiteral(claimType, input.environment);

  if (!input.items || input.items.length === 0) {
    throw new SerializationError('item', 'a claim needs at least one service');
  }
  assertSequences('item', input.items);
  assertSequences('careTeam', input.careTeam ?? []);
  assertSequences('diagnosis', input.diagnoses ?? []);
  assertSequences('supportingInfo', input.supportingInfo ?? []);
  for (const i of input.items) {
    if (!i.patientInvoiceIdentifier?.trim()) {
      throw new SerializationError(
        'item.patientInvoice',
        'the patient invoice identifier is mandatory on every item (V2.7 §7.4.2.2)',
      );
    }
    if (!Number.isFinite(i.patientShare) || i.patientShare < 0) {
      throw new SerializationError(
        'item.patientShare',
        'the patient share is the amount collected: zero or more',
      );
    }
  }
  if (!input.episodeIdentifier?.value?.trim()) {
    throw new SerializationError(
      'extension-episode',
      'the episode identifier is mandatory at Claim level (V2.7 §7.4.2.1)',
    );
  }
  const preAuthRefs = input.preAuthRefs ?? [];
  if (preAuthRefs.some((r) => !String(r).trim())) {
    throw new SerializationError(
      'preAuthRef',
      'an empty reference is not sent',
    );
  }
  if (new Set(preAuthRefs).size !== preAuthRefs.length) {
    throw new SerializationError('preAuthRef', 'a reference is listed once');
  }

  if (input.emergency) {
    if (claimType !== 'PROFESSIONAL') {
      throw new SerializationError(
        'emergency',
        'an emergency encounter is accepted only on a Professional claim (D-EMER-01, V2.7 §9.19)',
      );
    }
    if (input.emergency.codedFields !== undefined) {
      throw new SerializationError(
        'emergency',
        'coded emergency fields wait for the official ValueSets (T134) and are not built',
      );
    }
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
  const episodeUrl = usable(NPHIES_EXTENSIONS.EPISODE, input.environment);
  const invoiceUrl = usable(
    NPHIES_EXTENSIONS.PATIENT_INVOICE,
    input.environment,
  );
  const shareUrl = usable(NPHIES_EXTENSIONS.PATIENT_SHARE, input.environment);

  const resources: FhirResource[] = [
    buildOrganization({
      id: ids.providerId,
      identifiers: [identifier(providerSystem, input.senderLicence)],
    }),
    buildOrganization({
      id: ids.insurerId,
      identifiers: [identifier(payerSystem, input.payerLicence)],
    }),
    buildPatient({
      id: ids.patientId,
      identifiers: [identifier(patientSystem, input.patient.identifierValue)],
      birthDate: input.patient.birthDate,
    }),
    buildCoverage({
      id: ids.coverageId,
      identifiers: [identifier(memberSystem, input.coverage.memberId)],
      beneficiaryRef: urn(ids.patientId),
      payorRef: urn(ids.insurerId),
      status: 'active',
    }),
  ];

  let encounterRef: string | undefined;
  if (input.emergency) {
    const e = input.emergency;
    const encounter = buildEncounter({
      id: ids.encounterId,
      status: 'finished',
      classCode: usable(
        NPHIES_EMERGENCY.ENCOUNTER_CLASS_EMER,
        input.environment,
      ),
      classSystem: usable(
        NPHIES_CLAIM_ELEMENTS.ENCOUNTER_CLASS_SYSTEM,
        input.environment,
      ),
      patientRef: urn(ids.patientId),
      periodStart: emergencyInstant('Encounter.period', e.encounterStart),
    });
    resources.push({
      ...encounter,
      extension: [
        {
          url: usable(
            NPHIES_EMERGENCY.TRIAGE_DATE_EXTENSION,
            input.environment,
          ),
          valueDateTime: emergencyInstant('extension-triageDate', e.triageDate),
        },
        {
          url: usable(
            NPHIES_EMERGENCY.EMERGENCY_SERVICE_START_EXTENSION,
            input.environment,
          ),
          valueDateTime: emergencyInstant(
            'extension-emergencyServiceStart',
            e.emergencyServiceStart,
          ),
        },
      ],
    });
    encounterRef = urn(ids.encounterId);
  } else if (input.encounter) {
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
      'all items of one claim use one currency',
    );
  }
  const [currency] = [...currencies];
  const totalCents = input.items.reduce((s, i) => s + toCents(i.net), 0);

  const items = input.items.map((i) => ({
    sequence: i.sequence,
    extension: [
      {
        url: invoiceUrl,
        valueIdentifier: identifier(
          input.patientInvoiceSystem,
          i.patientInvoiceIdentifier,
        ),
      },
      { url: shareUrl, valueMoney: money(i.patientShare, i.currency) },
    ],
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
    ...(i.servicedStart ? { servicedDate: completeDate(i.servicedStart) } : {}),
    ...(encounterRef ? { encounter: [{ reference: encounterRef }] } : {}),
    quantity: { value: i.quantity },
    unitPrice: money(i.unitPrice, i.currency),
    factor: i.factor,
    // `net` already includes the tax (V2.7 §3.5).
    net: money(i.net, i.currency),
  }));

  const claim: FhirResource = {
    resourceType: 'Claim',
    id: ids.claimId,
    extension: [
      {
        url: episodeUrl,
        valueIdentifier: identifier(
          input.episodeIdentifier.system,
          input.episodeIdentifier.value,
        ),
      },
    ],
    identifier: [identifier(input.identifier.system, input.identifier.value)],
    status: 'active',
    type: codeableConcept([{ system: typeSystem, code: typeLiteral }]),
    ...(input.emergency
      ? {
          subType: codeableConcept([
            {
              system: usable(
                NPHIES_CLAIM_ELEMENTS.CLAIM_SUBTYPE_SYSTEM,
                input.environment,
              ),
              code: usable(
                NPHIES_EMERGENCY.CLAIM_SUBTYPE_EMR,
                input.environment,
              ),
            },
          ]),
        }
      : {}),
    use: 'claim',
    patient: { reference: urn(ids.patientId) },
    created: dateTimeWithZone(input.created ?? timestamp.toISOString()),
    insurer: { reference: urn(ids.insurerId) },
    provider: { reference: urn(ids.providerId) },
    priority: codeableConcept([
      { system: prioritySystem, code: priorityNormal } as FhirCoding,
    ]),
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
    ...(input.accident
      ? {
          accident: {
            date: completeDate(input.accident.date),
            type: codeableConcept([
              {
                system: usable(
                  NPHIES_CLAIM_ELEMENTS.ACCIDENT_TYPE_SYSTEM,
                  input.environment,
                ),
                code: input.accident.type,
              },
            ]),
          },
        }
      : {}),
    insurance: [
      {
        sequence: 1,
        focal: true,
        coverage: { reference: urn(ids.coverageId) },
        ...(preAuthRefs.length ? { preAuthRef: preAuthRefs } : {}),
      },
    ],
    item: items,
    total: money(totalCents / 100, currency),
  };

  return buildMessageBundle({
    environment: input.environment,
    event: NPHIES_EVENTS.CLAIM_REQUEST,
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
