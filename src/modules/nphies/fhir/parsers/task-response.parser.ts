/**
 * Task response parser for cancel and status responses (spec 020, task T107; V2.7 §6.2.9 Table 13, change history v3.4;
 * R-34; IG-CHK046, IG-CHK013; TXN-CHK022).
 *
 * The outcome of a cancel or a status check comes ONLY from the parsed Task content: `Task.status` and `Task.output`.
 * Never from the HTTP status, never from `MessageHeader.response.code` alone. An error output is a
 * `valueCodeableConcept` whose code must be selected from the adjudication-error ValueSet (v3.4); that list is PENDING
 * MISS-02 (completed in T205), so the set of known codes is a parameter that is EMPTY by default, and a code outside it is
 * reported as unknown. An unknown status or an unknown error code makes the outcome `UNRECOGNISED`, so the subject goes
 * to `OUTCOME_UNKNOWN` (XCIX) and is never read as success or failure by guessing.
 *
 * The input is untrusted (R-09): every field is type-checked and the parser never throws on shape. It never reads free
 * text (`Task.statusReason.text`, `OperationOutcome.diagnostics`), which may carry PHI.
 */

/**
 * `Task.status` is a core FHIR R4 required binding, so these literals are not NPHIES-specific.
 * `completed` is the only status that means the request was carried out.
 */
const TASK_STATUSES = [
  'draft',
  'requested',
  'received',
  'accepted',
  'rejected',
  'ready',
  'cancelled',
  'in-progress',
  'on-hold',
  'failed',
  'completed',
  'entered-in-error',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export type TaskOutcome =
  /** The payer carried the request out (`Task.status = completed` and no error output). */
  | 'COMPLETED'
  /** The payer refused or failed it (`rejected`, `failed`, or an error output with a KNOWN code). */
  | 'FAILED'
  /** Still being worked on (`requested`, `received`, `accepted`, `ready`, `in-progress`, `on-hold`). */
  | 'IN_PROGRESS'
  /** The status or an error code is not one this build knows. The subject goes to OUTCOME_UNKNOWN. */
  | 'UNRECOGNISED';

export interface ParsedTaskResponse {
  /** A Task resource was found. */
  found: boolean;
  /** The raw `Task.status`, or null. */
  status: string | null;
  outcome: TaskOutcome;
  /** Codes of the error outputs, sanitized and raw. */
  errorCodes: string[];
  /** Values this parser saw and could not place; kept for the register, never interpreted. */
  unknownCodes: string[];
}

export interface TaskParseOptions {
  /**
   * Codes of the adjudication-error ValueSet. EMPTY until MISS-02 is imported (T205): then every error code is unknown
   * and a response with an error output is `UNRECOGNISED`. In `simulated` the caller passes the synthetic codes.
   */
  knownErrorCodes?: ReadonlySet<string>;
}

type Json = Record<string, any>;

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 ? v : null;

const IN_PROGRESS = new Set<string>([
  'requested',
  'received',
  'accepted',
  'ready',
  'in-progress',
  'on-hold',
  'draft',
]);

function parseBody(body: Buffer | string | Json): Json | null {
  if (Buffer.isBuffer(body) || typeof body === 'string') {
    try {
      const v = JSON.parse(body.toString());
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  }
  return body && typeof body === 'object' ? body : null;
}

export function parseTaskResponse(
  body: Buffer | string | Json,
  options: TaskParseOptions = {},
): ParsedTaskResponse {
  const empty: ParsedTaskResponse = {
    found: false,
    status: null,
    outcome: 'UNRECOGNISED',
    errorCodes: [],
    unknownCodes: [],
  };
  const doc = parseBody(body);
  if (!doc) return empty;

  const entries: Json[] = Array.isArray(doc.entry) ? doc.entry : [];
  const task = entries
    .map((e) => e?.resource)
    .find(
      (r): r is Json =>
        !!r && typeof r === 'object' && r.resourceType === 'Task',
    );
  if (!task) return empty;

  const known = options.knownErrorCodes ?? new Set<string>();
  const unknownCodes: string[] = [];
  const errorCodes: string[] = [];

  const outputs: Json[] = Array.isArray(task.output) ? task.output : [];
  for (const o of outputs) {
    // An error output is a valueCodeableConcept; `type=error` is optional in the printed tables, so an output that
    // names another type is not an error and is skipped.
    const typeCode = str(o?.type?.coding?.[0]?.code);
    if (typeCode && typeCode !== 'error') continue;
    const codings: Json[] = Array.isArray(o?.valueCodeableConcept?.coding)
      ? o.valueCodeableConcept.coding
      : [];
    const code = str(codings[0]?.code);
    if (!code) continue;
    errorCodes.push(code);
    if (!known.has(code)) unknownCodes.push(`error:${code}`);
  }

  const status = str(task.status);
  let outcome: TaskOutcome;
  if (!status || !(TASK_STATUSES as readonly string[]).includes(status)) {
    if (status) unknownCodes.push(`status:${status}`);
    outcome = 'UNRECOGNISED';
  } else if (unknownCodes.some((c) => c.startsWith('error:'))) {
    outcome = 'UNRECOGNISED';
  } else if (
    errorCodes.length > 0 ||
    status === 'failed' ||
    status === 'rejected'
  ) {
    outcome = 'FAILED';
  } else if (status === 'completed') {
    outcome = 'COMPLETED';
  } else if (IN_PROGRESS.has(status)) {
    outcome = 'IN_PROGRESS';
  } else {
    // `cancelled` and `entered-in-error` describe the Task itself, not the claim or authorization it was about.
    unknownCodes.push(`status:${status}`);
    outcome = 'UNRECOGNISED';
  }

  return { found: true, status, outcome, errorCodes, unknownCodes };
}
