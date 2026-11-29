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
  EPISODE: pending('V2.7 §7.4.2.1', 'Mandatory on Claim; URL pending MISS-01.'),
  PATIENT_INVOICE: unresolved(
    null,
    'V2.7 §7.4.2.2 (OQ-PLN-02)',
    'URL casing differs in V2.7.',
  ),
  PATIENT_SHARE: pending('V2.7 §3.5', 'URL pending MISS-01.'),
  ADJUDICATION_OUTCOME: pending(
    'V2.7 §6.2.6 (MISS-02)',
    'Codes pending MISS-02.',
  ),
  NOT_IN_FORCE_REASON: pending(
    'V2.7 §7.1.2.1 (MISS-01)',
    'Extension URL pending the Profiles Excel; the parser reports the reason as absent until it is known (T102).',
  ),
  SITE_ELIGIBILITY_SYSTEM: confirmed(
    'http://nphies.sa/Terminology/CodeSystem/siteEligibility',
    'V2.7 §7.1.2.1',
    'As printed.',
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

/** Canonical roots known to belong to the HTML IG V1.0.0 Draft, which is not the baseline (heuristic guard). */
export const HTML_IG_CANONICAL_MARKERS: readonly string[] = [
  'nphies.sa/fhir/ksa/nphies-fs',
];
