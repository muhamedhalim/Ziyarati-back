/**
 * NPHIES contract registry, PDF Insurance Services IG V2.7 (Jan 2025). Spec 020, task T070.
 *
 * The ONLY place where an NPHIES URL, event code, extension URL or ValueSet constant may be written
 * (contracts/fhir-v2.7-mapping.md, boundary rule 2). Every entry carries:
 *   - `section`: the V2.7 section it comes from (or the open question that blocks it),
 *   - `status`:  CONFIRMED_IN_V2_7 (printed in V2.7), PENDING (delegated to a file we do not have yet:
 *                MISS-01 profiles Excel, MISS-02 code files, MISS-04 samples) or
 *                UNRESOLVED (V2.7 contradicts itself, or a written NPHIES answer is needed).
 *   - `value`:   `null` when the constant is not known. A value is never guessed.
 *
 * A builder obtains a constant only through `usable()`. Outside `simulated`, a `PENDING` or `UNRESOLVED`
 * entry (or one without a value) is refused. `T095` (G-FREEZE) is the only task that may move an entry
 * to `CONFIRMED_IN_V2_7`, and only against a written answer or artefact.
 */

export type ContractStatus = 'CONFIRMED_IN_V2_7' | 'PENDING' | 'UNRESOLVED';
export type ContractEnvironment = 'simulated' | 'oba' | 'production';

export interface ContractEntry {
  /** The constant, or `null` while it is not known. */
  readonly value: string | null;
  /** V2.7 section, or the register row that blocks the value. */
  readonly section: string;
  readonly status: ContractStatus;
  /** Optional explanation (conflict, candidate values). Never a secret. */
  readonly note?: string;
}

const confirmed = (
  value: string,
  section: string,
  note?: string,
): ContractEntry => ({ value, section, status: 'CONFIRMED_IN_V2_7', note });

const unresolved = (
  value: string | null,
  section: string,
  note: string,
): ContractEntry => ({ value, section, status: 'UNRESOLVED', note });

const pending = (section: string, note: string): ContractEntry => ({
  value: null,
  section,
  status: 'PENDING',
  note,
});

/** Message event codes (§6.2.7 to §6.2.9; the code system itself is UNRESOLVED below). */
export const NPHIES_EVENTS = {
  ELIGIBILITY_REQUEST: confirmed('eligibility-request', 'V2.7 §6.2.8'),
  ELIGIBILITY_RESPONSE: confirmed('eligibility-response', 'V2.7 §6.2.8'),
  // The prior authorization pair is printed two ways in V2.7 (EXT-06 / OQ-FHIR-04).
  PRIORAUTH_REQUEST: unresolved(
    'priorauth-request',
    'V2.7 §6.2.8 vs §6.2.5 (EXT-06, OQ-FHIR-04)',
    'Candidate: priorauth-request or authorization-request. Not emitted outside simulated.',
  ),
  PRIORAUTH_RESPONSE: unresolved(
    'priorauth-response',
    'V2.7 §6.2.8 vs §6.2.5 (EXT-06, OQ-FHIR-04)',
    'Candidate: priorauth-response or authorization-response.',
  ),
  // §6.2.7 prints `claim-request`, §6.2.5 prints `claim`: also a conflict.
  CLAIM_REQUEST: unresolved(
    'claim-request',
    'V2.7 §6.2.7 vs §6.2.5 (OQ-FHIR-04)',
    'Candidate: claim-request or claim.',
  ),
  CLAIM_RESPONSE: confirmed('claim-response', 'V2.7 §6.2.8'),
  STATUS_CHECK: confirmed('status-check', 'V2.7 §6.2.9'),
  STATUS_RESPONSE: confirmed('status-response', 'V2.7 §6.2.9'),
  CANCEL_REQUEST: confirmed('cancel-request', 'V2.7 §6.2.9'),
  CANCEL_RESPONSE: confirmed('cancel-response', 'V2.7 §6.2.9'),
  POLL_REQUEST: confirmed('poll-request', 'V2.7 §6.3.4.1'),
  POLL_RESPONSE: confirmed('poll-response', 'V2.7 §6.3.4.1'),
  COMMUNICATION: confirmed('communication', 'V2.7 §6.2.8'),
  COMMUNICATION_REQUEST: confirmed('communication-request', 'V2.7 §6.2.8'),
  PAYMENT_RECONCILIATION: confirmed('payment-reconciliation', 'V2.7 §6.2.8'),
  PAYMENT_NOTICE: confirmed('payment-notice', 'V2.7 §6.2.8'),
  ACKNOWLEDGEMENT: confirmed('acknowledgement', 'V2.7 §6.2.8'),
  ADVANCED_AUTHORIZATION: pending(
    'V2.7 §6.2.8 (OQ-SCOPE-02)',
    'Scope is unknown; the code is not built.',
  ),
} as const;

/** CodeSystem URI of the message events: V2.7 prints two different URIs (EXT-05, OQ-FHIR-03). */
export const NPHIES_EVENT_CODE_SYSTEM: ContractEntry = unresolved(
  null,
  'V2.7 §6.2.8 vs §6.2.10 (EXT-05, OQ-FHIR-03)',
  'Two printed candidates differ; none is chosen here.',
);

/** Licence identifier systems printed in the §6.2.10 sample message. */
export const NPHIES_IDENTIFIER_SYSTEMS = {
  PROVIDER_LICENSE: confirmed(
    'http://nphies.sa/license/provider-license',
    'V2.7 §6.2.10, §6.2.12',
    'Printed in the sample message. Level of the licence: OQ-PRV-01.',
  ),
  PAYER_LICENSE: confirmed(
    'http://nphies.sa/license/payer-license',
    'V2.7 §6.2.10, §6.2.12',
    'Printed in the sample message.',
  ),
  // Candidates for the simulator only (T097/T098). The real systems come with the Profiles Excel and the code files.
  PATIENT_IDENTIFIER: unresolved(
    'urn:ziyarati:simulated:patient-identifier',
    'V2.7 §6.2.5 (MISS-01, MISS-02, OQ-IDM-01)',
    'Patient identifier system and type codes are PENDING; this synthetic URN is used only in simulated.',
  ),
  COVERAGE_MEMBER_ID: unresolved(
    'urn:ziyarati:simulated:coverage-member-id',
    'V2.7 §9.14 (MISS-01, MISS-02)',
    'Coverage identifier system is PENDING; this synthetic URN is used only in simulated.',
  ),
} as const;

/** Extensions and terminology whose URL V2.7 names but does not print in a form we can rely on. */
export const NPHIES_EXTENSIONS = {
  // Phase 5 (T120): synthetic simulated-only candidates, so the structural Claim builder can run on the simulator. The
  // real URLs (and the casing of the patient-invoice one, OQ-PLN-02) come with MISS-01 (T095/T131): none is guessed.
  EPISODE: unresolved(
    'urn:ziyarati:simulated:extension-episode',
    'V2.7 §7.4.2.1 (MISS-01)',
    'Mandatory on Claim. Synthetic simulated-only URL; the NPHIES URL is PENDING MISS-01.',
  ),
  PATIENT_INVOICE: unresolved(
    'urn:ziyarati:simulated:extension-patientinvoice',
    'V2.7 §7.4.2.2 (OQ-PLN-02)',
    'URL casing differs in V2.7. Synthetic simulated-only URL; no casing is chosen.',
  ),
  PATIENT_SHARE: unresolved(
    'urn:ziyarati:simulated:extension-patientshare',
    'V2.7 §3.5 (MISS-01)',
    'Synthetic simulated-only URL; the NPHIES URL is PENDING MISS-01.',
  ),
  ADJUDICATION_OUTCOME: pending(
    'V2.7 §6.2.6 (MISS-02)',
    'Codes pending MISS-02.',
  ),
  NOT_IN_FORCE_REASON: pending(
    'V2.7 §7.1.2.1 (MISS-01)',
    'Extension URL pending the Profiles Excel; the parser reports the reason as absent until it is known (T102).',
  ),
  // Downgraded from CONFIRMED on 2026-11-30 (EXT-14, OQ-TRM-04). V2.7 prints this URI once, in the §7.1.2.1 sample (p.100,
  // a sample that also misspells `coding` as `Coding`), with a capital `T`; every other V2.7 terminology URI is lower-case
  // `terminology`, and the nphies-fs#1.0.0 draft defines `http://nphies.sa/terminology/CodeSystem/siteEligibility`. URI paths
  // are case-sensitive, so no casing is chosen. The printed value stays a simulated candidate; the parser still reads only it.
  SITE_ELIGIBILITY_SYSTEM: unresolved(
    'http://nphies.sa/Terminology/CodeSystem/siteEligibility',
    'V2.7 §7.1.2.1 (EXT-14, OQ-TRM-04)',
    'Casing conflict: V2.7 sample `Terminology` vs lower-case `terminology` elsewhere in V2.7 and in nphies-fs#1.0.0.',
  ),
} as const;

/**
 * Claim type literals (Phase 4, T104/T105). Owner decision 1 limits the product to Professional, Dental (`oral` in core
 * FHIR R4) and Vision (V2.7 §3.5, §9.8). The candidates below are the core FHIR R4 `claim-type` codes: they are used
 * in `simulated` only. The `oral` literal stays UNRESOLVED until NPHIES answers OQ-TRM-03 (task T115).
 */
export const NPHIES_CLAIM_TYPES = {
  PROFESSIONAL: unresolved(
    'professional',
    'V2.7 §3.5, §9.8 (MISS-01, OQ-TRM-03)',
    'Core FHIR R4 claim-type code; the NPHIES binding is PENDING the Profiles Excel.',
  ),
  DENTAL: unresolved(
    'oral',
    'V2.7 §3.5, §9.8 (OQ-TRM-03)',
    'Dental is `oral` in core FHIR R4; whether NPHIES uses `oral` or `dental` is an open question.',
  ),
  VISION: unresolved(
    'vision',
    'V2.7 §3.5, §9.8 (MISS-01, OQ-TRM-03)',
    'Core FHIR R4 claim-type code; the NPHIES binding is PENDING the Profiles Excel.',
  ),
} as const;

/**
 * Structural element systems and codes of the Claim, Task and Encounter builders (Phase 4). Every one is a candidate
 * taken from core FHIR R4 and is used in `simulated` only; the NPHIES bindings come with MISS-01 and MISS-02.
 */
export const NPHIES_CLAIM_ELEMENTS = {
  CLAIM_TYPE_SYSTEM: unresolved(
    'urn:ziyarati:simulated:claim-type',
    'V2.7 §9.8 (MISS-01, MISS-02)',
    'Synthetic simulated-only system for the core FHIR R4 claim-type code set; the NPHIES system is PENDING.',
  ),
  PROCESS_PRIORITY_SYSTEM: unresolved(
    'urn:ziyarati:simulated:process-priority',
    'V2.7 §9.8 (MISS-01, MISS-02)',
    'Synthetic simulated-only system; Claim.priority is required by core FHIR R4.',
  ),
  PROCESS_PRIORITY_NORMAL: unresolved(
    'normal',
    'V2.7 §9.8 (MISS-01, MISS-02)',
    'Core FHIR R4 code.',
  ),
  RELATED_CLAIM_RELATIONSHIP_SYSTEM: unresolved(
    'urn:ziyarati:simulated:related-claim-relationship',
    'V2.7 §7.3.1 Table 37 (MISS-02)',
    'Synthetic simulated-only system for the core FHIR R4 relationship codes of `Claim.related.relationship`.',
  ),
  RELATED_CLAIM_PRIOR: confirmed(
    'prior',
    'V2.7 §7.3.1 Table 37',
    'A restatement carries related.claim with relationship=prior.',
  ),
  ENCOUNTER_CLASS_SYSTEM: unresolved(
    'urn:ziyarati:simulated:encounter-class',
    'V2.7 §6.2.5 (MISS-02)',
    'Synthetic simulated-only system. The NPHIES class system and codes are PENDING MISS-02.',
  ),
  ENCOUNTER_CLASS_AMBULATORY: unresolved(
    'AMB',
    'V2.7 §6.2.5 (MISS-02)',
    'Ambulatory; the NPHIES encounter class codes are PENDING MISS-02.',
  ),
  CLAIM_IDENTIFIER_SYSTEM: unresolved(
    'urn:ziyarati:simulated:authorization-identifier',
    'V2.7 §6.7 (MISS-01)',
    'The provider-owned namespace of Claim.identifier is a business decision; this synthetic URN is simulated only.',
  ),
  // Phase 5 (T120, T133): accident and claim sub-type candidates, simulated only.
  ACCIDENT_TYPE_SYSTEM: unresolved(
    'urn:ziyarati:simulated:accident-type',
    'V2.7 §6.3.12 (MISS-02)',
    'Synthetic simulated-only system of Claim.accident.type; the NPHIES system and codes are PENDING MISS-02.',
  ),
  CLAIM_SUBTYPE_SYSTEM: unresolved(
    'urn:ziyarati:simulated:claim-subtype',
    'V2.7 §9.19 (MISS-02)',
    'Synthetic simulated-only system of Claim.subType; the NPHIES system is PENDING MISS-02.',
  ),
} as const;

/**
 * Emergency encounter (decision D-EMER-01, OD-06; V2.7 §9.19). Only the two codes V2.7 prints are confirmed. The extension
 * URLs are synthetic simulated-only candidates (MISS-01), and every coded emergency field (triage category, arrival code,
 * disposition) is absent on purpose: it waits for the official ValueSets (T134, MISS-02).
 */
export const NPHIES_EMERGENCY = {
  // Downgraded from CONFIRMED on 2026-11-30 (EXT-15, OQ-TRM-05). V2.7 §9.19 (p.129) shows `[EMR]`, `[IP]`, `[OP]` as table
  // labels, and V2.7 p.94 ("claim subtype = IMP") uses yet another inpatient form; the nphies-fs#1.0.0 draft CodeSystem
  // `claim-subtype` defines the codes `emr`, `op`, `ip` in lower case. Codes are case-sensitive, so none is chosen.
  CLAIM_SUBTYPE_EMR: unresolved(
    'EMR',
    'V2.7 §9.19 (EXT-15, OQ-TRM-05)',
    'Case conflict: V2.7 table label `EMR` vs code `emr` in nphies-fs#1.0.0 claim-subtype. Simulated candidate only.',
  ),
  ENCOUNTER_CLASS_EMER: confirmed(
    'EMER',
    'V2.7 §9.19',
    'The Encounter.class of an emergency encounter.',
  ),
  TRIAGE_DATE_EXTENSION: unresolved(
    'urn:ziyarati:simulated:extension-triageDate',
    'V2.7 §9.19 (MISS-01)',
    'Synthetic simulated-only URL; the NPHIES URL is PENDING MISS-01.',
  ),
  EMERGENCY_SERVICE_START_EXTENSION: unresolved(
    'urn:ziyarati:simulated:extension-emergencyServiceStart',
    'V2.7 §9.19 (MISS-01)',
    'Synthetic simulated-only URL; the NPHIES URL is PENDING MISS-01.',
  ),
} as const;

/** Task codes and inputs (V2.7 §6.2.9 Table 13). The code system and literals are PENDING MISS-02. */
export const NPHIES_TASK_ELEMENTS = {
  TASK_CODE_SYSTEM: unresolved(
    'urn:ziyarati:simulated:task-code',
    'V2.7 §6.2.9 Table 13 (MISS-02)',
    'The code system of Task.code is PENDING MISS-02; this synthetic URN is simulated only.',
  ),
  TASK_CANCEL: unresolved(
    'cancel',
    'V2.7 §6.2.9 Table 13 (MISS-02)',
    'Printed as a word in V2.7; the system is PENDING.',
  ),
  TASK_STATUS: unresolved(
    'status',
    'V2.7 §6.2.9 Table 13 (MISS-02)',
    'Printed as a word in V2.7; the system is PENDING.',
  ),
  TASK_POLL: unresolved(
    'poll',
    'V2.7 §6.3.4.1 (MISS-02)',
    'Printed as a word in V2.7; the system is PENDING.',
  ),
  TASK_INPUT_TYPE_SYSTEM: unresolved(
    'urn:ziyarati:simulated:task-input',
    'V2.7 §6.2.9 Table 13 (MISS-02)',
    'The code system of Task.input.type is PENDING MISS-02.',
  ),
  TASK_INPUT_NULLIFY: unresolved(
    'nullify',
    'V2.7 §6.2.9 Table 13 (OQ-PLN-08)',
    'Built only when a service passes it, which none does until T127.',
  ),
  /** Poll Task inputs (T142; V2.7 §6.3.4.1 Table 26 names them; the exact codes and value types are PENDING MISS-02). */
  TASK_INPUT_INCLUDE_TYPE: unresolved(
    'include-message-type',
    'V2.7 §6.3.4.1 Table 26 (MISS-02)',
    'The name and the value type (valueCode) are printed in V2.7 Table 26; the code system is PENDING (MISS-02).',
  ),
  TASK_INPUT_EXCLUDE_TYPE: unresolved(
    'exclude-message-type',
    'V2.7 §6.3.4.1 Table 26 (MISS-02)',
    'Name and value type (valueCode) printed in V2.7 Table 26; mutually exclusive with the include input.',
  ),
  TASK_INPUT_COUNT: unresolved(
    'count',
    'V2.7 §6.3.4.1 Table 26 (MISS-02)',
    'valuePositiveInt, at most 100, 1 when absent (V2.7 Table 26); the code system is PENDING (MISS-02).',
  ),
  TASK_INPUT_PERIOD: unresolved(
    'period',
    'V2.7 §6.3.4.1 Table 26 (MISS-02)',
    'valuePeriod (V2.7 Table 26); the code system is PENDING (MISS-02).',
  ),
} as const;

/**
 * PaymentNotice (T162; V2.7 §7.8, §9.21). The payment status code, its system and the behaviour after a bank difference are
 * PENDING (OQ-PLN-03, MISS-02, OQ-PLN-05): they have NO value, so a builder that needs one is refused in every
 * environment, exactly like any other unresolved constant (T163).
 */
export const NPHIES_PAYMENT_NOTICE = {
  PAYMENT_STATUS_CODE: pending(
    'V2.7 §9.21 (OQ-PLN-03, MISS-02)',
    'The PaymentNotice payment status code and its system are not available.',
  ),
  NOTICE_AFTER_BANK_DIFFERENCE: pending(
    'V2.7 §7.8 (OQ-PLN-05)',
    'Which amount and status a notice carries after the bank received a different amount is not answered.',
  ),
} as const;

/**
 * Communication attachments (T154; V2.7 §3.4.1 and §3.3.1). The IG lists exactly two kinds of document (PDF, JPEG), requires
 * contentType, title and creation, lets data be inline base64, and caps Attachment.title at 250 characters. It states NO maximum
 * size for an attachment, and Communication.payload is laid out only in the Profiles Excel (MISS-01): the size stays a
 * ZiyaraTech planning value and the payload layout stays a simulator candidate.
 */
export const NPHIES_ATTACHMENT = {
  MIME_PDF: confirmed('application/pdf', 'V2.7 §3.4.1'),
  MIME_JPEG: confirmed('image/jpeg', 'V2.7 §3.4.1'),
  TITLE_MAX_LENGTH: confirmed(
    '250',
    'V2.7 §3.3.1',
    'Attachment.title, English characters.',
  ),
  MAX_BYTES: pending(
    'V2.7 §3.4.1 / MISS-01',
    'No maximum attachment size is stated in V2.7.',
  ),
} as const;

/** Profile version suffix `|x.y.z` (§3.5): V2.7 contradicts itself (EXT-09, OQ-FHIR-02). */
export const NPHIES_PROFILE_VERSION_SUFFIX: ContractEntry = unresolved(
  null,
  'V2.7 §3.5 (EXT-09, OQ-FHIR-02)',
  'Not emitted outside simulated until NPHIES answers.',
);

/** The groups that the registry spec iterates. */
export const NPHIES_CONTRACT_GROUPS: Record<
  string,
  Record<string, ContractEntry> | ContractEntry
> = {
  NPHIES_EVENTS,
  NPHIES_EVENT_CODE_SYSTEM,
  NPHIES_IDENTIFIER_SYSTEMS,
  NPHIES_EXTENSIONS,
  NPHIES_CLAIM_TYPES,
  NPHIES_CLAIM_ELEMENTS,
  NPHIES_EMERGENCY,
  NPHIES_TASK_ELEMENTS,
  NPHIES_PAYMENT_NOTICE,
  NPHIES_ATTACHMENT,
  NPHIES_PROFILE_VERSION_SUFFIX,
};

export class ContractUnavailableError extends Error {
  constructor(
    readonly section: string,
    readonly status: ContractStatus,
    environment: ContractEnvironment,
  ) {
    super(
      `NPHIES contract constant (${section}) is ${status} and cannot be used in "${environment}".`,
    );
    this.name = 'ContractUnavailableError';
  }
}

/**
 * The constant to emit, or a refusal. `simulated` may use a candidate value of an unresolved entry;
 * an entry without any value is refused everywhere, because nothing can be emitted.
 */
export function usable(
  entry: ContractEntry,
  environment: ContractEnvironment,
): string {
  const allowedHere =
    entry.status === 'CONFIRMED_IN_V2_7' || environment === 'simulated';
  if (!allowedHere || entry.value === null) {
    throw new ContractUnavailableError(
      entry.section,
      entry.status,
      environment,
    );
  }
  return entry.value;
}

/**
 * Markers that only the HTML IG `nphies-fs#1.0.0` Draft uses, and that V2.7 never prints (checked 2026-11-30 against the
 * local package `specs/nphies/package.tgz` and the V2.7 PDF text). The former marker `nphies.sa/fhir/ksa/nphies-fs` was
 * removed: V2.7 §3.5 itself prints every extension URL under that root (p.52-57), so it cannot tell the two artefacts apart.
 */
export const HTML_IG_CANONICAL_MARKERS: readonly string[] = [
  '|1.0.0', // business-version suffix on every profile reference of the 1.0.0 examples; V2.7 §3.5 defers the suffix
  'nphies.sa/fhir/ksa/nphies-fs/ImplementationGuide',
  'nphies.sa/fhir/ksa/nphies-fs/CapabilityStatement',
  'nphies.sa/fhir/ksa/nphies-fs/MessageDefinition',
];

/** The profile root that V2.7 and the 1.0.0 Draft share. A value under it must be one V2.7 prints (below). */
export const NPHIES_STRUCTURE_DEFINITION_ROOT =
  'nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/';

/**
 * Every StructureDefinition URL printed in the V2.7 PDF, exactly as printed (case kept), with its pages. Extracted on
 * 2026-11-30 from the PDF text (`pdftotext -raw`, line-wrapped URLs re-joined). This is NOT a list of confirmed contract
 * values: an entry still needs T095 before it can be used. It exists so that the registry can refuse a URL that only the
 * 1.0.0 Draft defines (for example `extension-patient-share`). Casing and spelling are kept as printed, including the
 * upper-case `NPHIES-fs` rows of p.52-54 and the `extesnion-` typo of p.56: choosing between variants is T095's job.
 */
export const V2_7_PRINTED_STRUCTURE_DEFINITIONS: Readonly<
  Record<string, string>
> = {
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-adjudication-outcome':
    'p.53',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-adjudication-reissue':
    'p.53',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-authorization-offline-date':
    'p.53',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-batch-count':
    'p.53',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-batch-identifier':
    'p.52',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-batch-item':
    'p.52',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-batch-period':
    'p.52',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-eligibility-offline-date':
    'p.53',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-eligibility-offline-reference':
    'p.53',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-eligibility-response':
    'p.53',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-encounter':
    'p.53',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-ksa-administrative-gender':
    'p.52',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-ksa-diagnosis-related-group':
    'p.53',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-package':
    'p.54',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-patientShare':
    'p.54',
  'http://NPHIES.sa/fhir/ksa/NPHIES-fs/StructureDefinition/extension-tax':
    'p.53',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/advanced-preauth|0.1.1':
    'p.54',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-absence-of-scientific-code':
    'p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-accountingPeriod':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-admissionSpecialty':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-advancedAuth-reason':
    'p.54',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-causeOfDeath':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-condition-onset':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-diagnosis':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-diagnosis-diagnosisCodeableConcept':
    'p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-diagnosis-sequence':
    'p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-diagnosis-type':
    'p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-dischargeSpecialty':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-emergencyArrivalCode':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-emergencyDepartmentDisposition':
    'p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-emergencyServiceStart':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-episode':
    'p.54, p.107',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-informationSequence':
    'p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-intendedLengthOfStay':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-maternity':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-medicationRequest':
    'p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-newborn':
    'p.54',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-occupation':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-patientInvoice':
    'p.54, p.107',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-pharmacist-substitute':
    'p.25, p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-prescribed-Medication':
    'p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-prescription':
    'p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-providerType':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-referringProvider':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-request':
    'p.24, p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-sender':
    'p.24, p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-sequence':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-serviceEventType':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-serviceProvider':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-siteEligibility':
    'p.54, p.100',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-strength':
    'p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo-category':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo-code':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo-reason':
    'p.56',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo-sequence':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo-timingDate':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo-timingPeriod':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo-valueAttachment':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo-valueBoolean':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo-valueQuantity':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo-valueReference':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-supportingInfo-valueString':
    'p.55',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-transfer':
    'p.54, p.103',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-transferAuthorizationNumber':
    'p.54',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-transferAuthorizationPeriod':
    'p.54',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-transferAuthorizationProvider':
    'p.54',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-triageCategory':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extension-triageDate':
    'p.57',
  'http://nphies.sa/fhir/ksa/nphies-fs/StructureDefinition/extesnion-pharmacist-Selection-Reason':
    'p.56',
};

/**
 * Whether a value may sit in this registry as far as artefact provenance goes: it carries no 1.0.0-only marker, and if it
 * is under the shared StructureDefinition root (any case) it is a URL V2.7 prints exactly.
 */
export function isV2_7Provenance(value: string): boolean {
  if (HTML_IG_CANONICAL_MARKERS.some((m) => value.includes(m))) return false;
  if (
    value.toLowerCase().includes(NPHIES_STRUCTURE_DEFINITION_ROOT.toLowerCase())
  ) {
    return Object.prototype.hasOwnProperty.call(
      V2_7_PRINTED_STRUCTURE_DEFINITIONS,
      value,
    );
  }
  return true;
}
