/**
 * Response classifier (spec 020, task T075; research R-07, R-27).
 *
 * Takes the raw outcome of one transmit and says what happened to the TRANSPORT and to the message
 * PROCESSING. It never derives an adjudication decision from HTTP status or from `outcome`: HTTP 200 alone
 * never means acceptance (standing constraint). A decision is read only from an extension whose URL the
 * caller supplies from the contract registry, and only when the processing outcome is `complete`.
 * Anything not recognised is `UNRECOGNISED` and the caller treats it as `OUTCOME_UNKNOWN` (XCIX).
 */

export interface SanitizedIssue {
  severity: string | null;
  /** FHIR issue code, e.g. `invalid`. Never free text. */
  code: string | null;
  /** First coded detail, never the human `diagnostics` text (it may carry PHI). */
  detailCode: string | null;
}

export type ProcessingOutcome = 'queued' | 'partial' | 'complete' | 'error';

export type BusinessOutcome =
  | { kind: 'QUEUED' }
  | { kind: 'ERROR'; issues: SanitizedIssue[] }
  | {
      kind: 'ELIGIBILITY';
      processingOutcome: ProcessingOutcome | null;
    }
  | {
      kind: 'ADJUDICATION';
      processingOutcome: 'complete' | 'partial';
      decision: string | null;
    }
  | { kind: 'TASK_RESULT'; taskStatus: string | null; errors: SanitizedIssue[] }
  | { kind: 'POLL_RESULT'; messages: Buffer[] }
  | { kind: 'ACK' }
  | { kind: 'UNRECOGNISED' };

export type Classified =
  | { transport: 'NO_RESPONSE' }
  | { transport: 'REJECTED_BY_NPHIES'; issues: SanitizedIssue[] }
  | {
      transport: 'DELIVERED';
      responseCode: 'ok' | 'transient-error' | 'fatal-error' | 'UNKNOWN';
      /** MessageHeader.response.identifier, the matching key. */
      respondsTo: string | null;
      business: BusinessOutcome;
      tags: Array<'queued-messages' | 'large-claim'>;
    };

export type TransmitOutcome =
  | { kind: 'NO_RESPONSE' }
  | { kind: 'HTTP'; status: number; body: Buffer };

export interface ClassifierOptions {
  /** URL of `extension-adjudication-outcome` from the registry, or null while PENDING (MISS-02). */
  adjudicationDecisionExtensionUrl?: string | null;
}

type Json = Record<string, any>;

function parse(body: Buffer): Json | null {
  try {
    const v = JSON.parse(body.toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function issuesOf(outcome: Json): SanitizedIssue[] {
  const list: Json[] = Array.isArray(outcome.issue) ? outcome.issue : [];
  return list.map((i) => ({
    severity: typeof i.severity === 'string' ? i.severity : null,
    code: typeof i.code === 'string' ? i.code : null,
    detailCode:
      typeof i.details?.coding?.[0]?.code === 'string'
        ? i.details.coding[0].code
        : null,
  }));
}

const RESPONSE_CODES = new Set(['ok', 'transient-error', 'fatal-error']);
const PROCESSING = new Set(['queued', 'partial', 'complete', 'error']);

function tagsOf(bundle: Json): Array<'queued-messages' | 'large-claim'> {
  const tags: Json[] = Array.isArray(bundle.meta?.tag) ? bundle.meta.tag : [];
  const out: Array<'queued-messages' | 'large-claim'> = [];
  for (const t of tags) {
    if (t?.code === 'queued-messages') out.push('queued-messages');
    if (t?.code === 'large-claim') out.push('large-claim');
  }
  return out;
}

function businessOf(
  entries: Json[],
  eventCode: string | null,
  options: ClassifierOptions,
): BusinessOutcome {
  const resources = entries.map((e) => e?.resource).filter(Boolean) as Json[];
  const outcomeOnly = resources.find(
    (r) => r.resourceType === 'OperationOutcome',
  );
  const task = resources.find((r) => r.resourceType === 'Task');
  const claimLike = resources.find(
    (r) =>
      r.resourceType === 'ClaimResponse' ||
      r.resourceType === 'CoverageEligibilityResponse',
  );

  if (eventCode === 'poll-response') {
    const inner = resources
      .filter((r) => r.resourceType === 'Bundle')
      .map((r) => Buffer.from(JSON.stringify(r), 'utf8'));
    return { kind: 'POLL_RESULT', messages: inner };
  }
  if (eventCode === 'acknowledgement') return { kind: 'ACK' };

  if (task) {
    const errors: SanitizedIssue[] = [];
    for (const o of Array.isArray(task.output) ? task.output : []) {
      const code = o?.valueCodeableConcept?.coding?.[0]?.code;
      if (typeof code === 'string') {
        errors.push({ severity: 'error', code: null, detailCode: code });
      }
    }
    return {
      kind: 'TASK_RESULT',
      taskStatus: typeof task.status === 'string' ? task.status : null,
      errors,
    };
  }

  if (claimLike) {
    const raw = claimLike.outcome;
    const processing =
      typeof raw === 'string' && PROCESSING.has(raw)
        ? (raw as ProcessingOutcome)
        : null;
    if (processing === 'queued') return { kind: 'QUEUED' };
    if (processing === 'error') {
      return {
        kind: 'ERROR',
        issues: outcomeOnly ? issuesOf(outcomeOnly) : [],
      };
    }
    if (claimLike.resourceType === 'CoverageEligibilityResponse') {
      return { kind: 'ELIGIBILITY', processingOutcome: processing };
    }
    if (processing === 'complete' || processing === 'partial') {
      let decision: string | null = null;
      const url = options.adjudicationDecisionExtensionUrl ?? null;
      if (processing === 'complete' && url) {
        const ext = (
          Array.isArray(claimLike.extension) ? claimLike.extension : []
        ).find((x: Json) => x?.url === url);
        const code = ext?.valueCodeableConcept?.coding?.[0]?.code;
        decision = typeof code === 'string' ? code : null;
      }
      return { kind: 'ADJUDICATION', processingOutcome: processing, decision };
    }
    return { kind: 'UNRECOGNISED' };
  }

  if (outcomeOnly) return { kind: 'ERROR', issues: issuesOf(outcomeOnly) };
  return { kind: 'UNRECOGNISED' };
}

export function classifyResponse(
  result: TransmitOutcome,
  options: ClassifierOptions = {},
): Classified {
  if (result.kind === 'NO_RESPONSE') return { transport: 'NO_RESPONSE' };

  const doc = parse(result.body);

  // An OperationOutcome alone at HTTP 300+ is a rejection by NPHIES (R-07).
  if (result.status >= 300) {
    if (doc?.resourceType === 'OperationOutcome') {
      return { transport: 'REJECTED_BY_NPHIES', issues: issuesOf(doc) };
    }
    return {
      transport: 'DELIVERED',
      responseCode: 'UNKNOWN',
      respondsTo: null,
      business: { kind: 'UNRECOGNISED' },
      tags: [],
    };
  }

  if (!doc || doc.resourceType !== 'Bundle') {
    // HTTP 200 with a body that is not a message Bundle is never read as acceptance.
    return {
      transport: 'DELIVERED',
      responseCode: 'UNKNOWN',
      respondsTo: null,
      business: { kind: 'UNRECOGNISED' },
      tags: [],
    };
  }

  const entries: Json[] = Array.isArray(doc.entry) ? doc.entry : [];
  const header = entries[0]?.resource;
  if (header?.resourceType !== 'MessageHeader') {
    return {
      transport: 'DELIVERED',
      responseCode: 'UNKNOWN',
      respondsTo: null,
      business: { kind: 'UNRECOGNISED' },
      tags: tagsOf(doc),
    };
  }

  const code = header.response?.code;
  const responseCode = RESPONSE_CODES.has(code)
    ? (code as 'ok' | 'transient-error' | 'fatal-error')
    : 'UNKNOWN';
  const respondsTo =
    typeof header.response?.identifier === 'string'
      ? header.response.identifier
      : null;
  const eventCode =
    typeof header.eventCoding?.code === 'string'
      ? header.eventCoding.code
      : null;

  return {
    transport: 'DELIVERED',
    responseCode,
    respondsTo,
    business: businessOf(entries.slice(1), eventCode, options),
    tags: tagsOf(doc),
  };
}
