/**
 * IG conformance map (spec 020, task T197; checklist nphies-ig-conformance, rows IG-CHK001..047).
 *
 * Each row names the automated tests that cover it (file relative to `src/modules/nphies/`, plus a marker
 * that must literally appear in that file, so a renamed or removed test breaks the report instead of
 * leaving a stale mapping), or says why it is BLOCKED. `conformance.contract.spec.ts` verifies the map and
 * writes the CI report. A row is never silently dropped.
 */
export interface ConformanceTest {
  file: string;
  marker: string;
}
export type ConformanceRow =
  | { id: string; title: string; tests: readonly ConformanceTest[] }
  | { id: string; title: string; blocked: string };

const T = (file: string, marker: string): ConformanceTest => ({ file, marker });
const registry = T(
  'fhir/nphies-contract.v2_7.spec.ts',
  'NPHIES contract registry',
);
const bundle = T(
  'fhir/builders/message-bundle.builder.spec.ts',
  'message Bundle builder',
);
const ser = T('fhir/serialization.spec.ts', 'FHIR serialization rules');
const outbound = T(
  'fhir/validators/validators.spec.ts',
  'outbound structural validator',
);
const cond = T('fhir/validators/validators.spec.ts', 'V2.7 conditional rules');
const inbound = T('fhir/validators/validators.spec.ts', 'inbound pipeline');
const claim = T(
  'fhir/builders/claim.builder.spec.ts',
  'structural Claim builder',
);
const claimResp = T(
  'fhir/parsers/claim-response.parser.spec.ts',
  'shared ClaimResponse parser',
);
const taskResp = T(
  'fhir/parsers/task-response.parser.spec.ts',
  'Task response parser',
);
const task = T('fhir/builders/task.builder.spec.ts', 'Task builder');
const net = T('claims/claim-net.spec.ts', 'claim item net');
const types = T('fhir/claim-types.spec.ts', 'claim-type allow-list');
const refs = T(
  'fhir/validators/validators.spec.ts',
  'referenced resource builders',
);

export const IG_CONFORMANCE_ROWS: readonly ConformanceRow[] = [
  {
    id: 'IG-CHK001',
    title: 'IG version identified and integrity-checked',
    tests: [registry],
  },
  {
    id: 'IG-CHK002',
    title: 'NPHIES confirms V2.7 (not HTML IG 1.0.0)',
    blocked: 'EXT: OQ-SRC-01/05, written NPHIES answer pending',
  },
  {
    id: 'IG-CHK003',
    title: 'FHIR base version pinned',
    blocked: 'BLOCKED(OQ-FHIR-01): exact 4.0.1 patch not stated in V2.7',
  },
  {
    id: 'IG-CHK004',
    title: 'KSA profile canonical with version suffix in meta.profile',
    tests: [registry, bundle],
  },
  {
    id: 'IG-CHK005',
    title: 'One contract registry with V2.7 citations',
    tests: [registry],
  },
  {
    id: 'IG-CHK006',
    title: 'No HTML IG element mixed in',
    tests: [
      registry,
      T('fhir/nphies-contract.v2_7.spec.ts', 'HTML IG 1.0.0 guard'),
    ],
  },
  {
    id: 'IG-CHK007',
    title: 'Bundle.type, first entry, GUID ids, timestamp, fullUrl',
    tests: [bundle, outbound],
  },
  { id: 'IG-CHK008', title: 'MessageHeader request elements', tests: [bundle] },
  {
    id: 'IG-CHK009',
    title: 'Response header parsing',
    tests: [
      inbound,
      T('fhir/response-classifier.spec.ts', 'response classifier'),
    ],
  },
  {
    id: 'IG-CHK010',
    title: 'Bundle composition per transaction',
    tests: [bundle, refs, claim],
  },
  {
    id: 'IG-CHK011',
    title: 'Message event codes per transaction',
    blocked:
      'EXT: event-code spelling conflict, NPHIES answer pending (EXT-05)',
  },
  {
    id: 'IG-CHK012',
    title: 'Event CodeSystem URI',
    blocked: 'EXT: OQ-FHIR-03 pending',
  },
  {
    id: 'IG-CHK013',
    title: 'Task-based transactions (cancel, nullify, poll, status)',
    tests: [task],
  },
  {
    id: 'IG-CHK014',
    title: 'Process-message operation',
    tests: [T('transport/simulated-nphies.gateway.spec.ts', 'describe(')],
  },
  {
    id: 'IG-CHK015',
    title: 'Element tables per profile in scope',
    blocked: 'BLOCKED(MISS-01): Profiles Excel absent (T205)',
  },
  {
    id: 'IG-CHK016',
    title: 'Must Support: populate when known, never reject',
    blocked: 'BLOCKED(MISS-01): Profiles Excel absent (T205)',
  },
  { id: 'IG-CHK017', title: 'Arrays stay arrays', tests: [ser] },
  { id: 'IG-CHK018', title: 'No empty or null elements', tests: [ser] },
  {
    id: 'IG-CHK019',
    title: 'Datatype formats and maximum lengths',
    tests: [ser],
  },
  {
    id: 'IG-CHK020',
    title: 'Claim and PA types limited to Professional, Oral, Vision',
    tests: [types],
  },
  {
    id: 'IG-CHK021',
    title: 'Institutional and Pharmacy excluded',
    tests: [types],
  },
  {
    id: 'IG-CHK022',
    title: 'extension-episode mandatory at Claim level',
    tests: [claim, cond],
  },
  {
    id: 'IG-CHK023',
    title: 'patient invoice extension on every item',
    tests: [claim, cond],
  },
  { id: 'IG-CHK024', title: 'extension-patientShare on items', tests: [claim] },
  {
    id: 'IG-CHK025',
    title: 'Response-side extensions parsed',
    tests: [claimResp],
  },
  {
    id: 'IG-CHK026',
    title: 'Optional request extensions only if in scope',
    tests: [T('claims/claim-scope-guards.spec.ts', 'describe(')],
  },
  {
    id: 'IG-CHK027',
    title: 'CodeableConcept system URI of bound ValueSet',
    blocked: 'BLOCKED(MISS-02): official code lists absent (T205)',
  },
  {
    id: 'IG-CHK028',
    title: 'Official code lists loaded with versions',
    tests: [
      T(
        'config/code-list-import.service.real-data.spec.ts',
        'NphiesCodeListImportService',
      ),
    ],
  },
  {
    id: 'IG-CHK029',
    title: 'ICD-AM clinical edits anticipated',
    tests: [T('claims/diagnosis-coding.validator.spec.ts', 'describe(')],
  },
  {
    id: 'IG-CHK030',
    title: 'Adjudication categories per item',
    tests: [claimResp],
  },
  {
    id: 'IG-CHK031',
    title: 'Rejection reason categories displayed',
    blocked: 'BLOCKED(MISS-02): code lists absent',
  },
  {
    id: 'IG-CHK032',
    title: 'Outbound validated before persistence and transmission',
    tests: [outbound],
  },
  {
    id: 'IG-CHK033',
    title: 'Inbound validated before driving state',
    tests: [inbound],
  },
  {
    id: 'IG-CHK034',
    title: 'BRVR business rules encoded',
    blocked: 'EXT: MISS-03 BRVR document absent',
  },
  {
    id: 'IG-CHK035',
    title: 'Machine-readable conformance package available',
    blocked:
      'EXT: OQ-SRC-04 / MISS-14. Only nphies-fs#1.0.0 (draft, excluded by NC-7) is held locally; no V2.7 package',
  },
  {
    id: 'IG-CHK036',
    title: 'Official JSON samples as golden fixtures',
    blocked:
      'BLOCKED(MISS-04): no V2.7 samples; the nphies-fs#1.0.0 examples are the excluded draft (T204)',
  },
  { id: 'IG-CHK037', title: 'Shadow billing net formula', tests: [net] },
  {
    id: 'IG-CHK038',
    title: 'Time comparisons within 15 minutes',
    tests: [ser],
  },
  {
    id: 'IG-CHK039',
    title: 'Each rule has an automated test (this report)',
    tests: [T('fhir/conformance.contract.spec.ts', 'IG conformance')],
  },
  {
    id: 'IG-CHK040',
    title: 'Every reference resolves in the same Bundle',
    tests: [cond, outbound],
  },
  { id: 'IG-CHK041', title: 'Supporting-info conditions', tests: [cond] },
  {
    id: 'IG-CHK042',
    title: 'Claim.accident for WPA/MVA diagnoses',
    tests: [cond],
  },
  {
    id: 'IG-CHK043',
    title: 'Emergency encounters (section 9.19)',
    tests: [claim],
  },
  { id: 'IG-CHK044', title: 'Days-supply on medication lines', tests: [cond] },
  {
    id: 'IG-CHK045',
    title: 'Datatype mandatory sub-elements',
    tests: [ser, cond],
  },
  {
    id: 'IG-CHK046',
    title: 'Cancel and status Task responses parsed',
    tests: [taskResp],
  },
  {
    id: 'IG-CHK047',
    title: 'extension-adjudication-outcome parsed',
    tests: [claimResp],
  },
];
