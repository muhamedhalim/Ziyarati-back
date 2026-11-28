import {
  Classified,
  ClassifierOptions,
  TransmitOutcome,
  classifyResponse,
} from '../response-classifier';
import { ValidationIssue } from './outbound-structural.validator';

/**
 * Inbound pipeline (spec 020, task T078; R-09, LXXXVIII): parse -> structural validate -> profile validate
 * hook -> map. Inbound content is untrusted: no field drives state before validation has passed, and an
 * invalid message is QUARANTINED with no state change. The profile hook is empty until the Profiles Excel
 * arrives (MISS-01, task T205).
 */

export type InboundResult =
  | { status: 'MAPPED'; classified: Classified; issues: [] }
  | {
      status: 'QUARANTINE';
      reason: 'UNPARSABLE' | 'STRUCTURE_INVALID' | 'PROFILE_INVALID';
      issues: ValidationIssue[];
    };

export type ProfileValidator = (
  bundle: Record<string, any>,
) => ValidationIssue[];

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The structural rules every inbound message must meet before anything is read from it. */
export function validateInboundStructure(
  doc: Record<string, any>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const add = (rule: string, section: string, path: string) =>
    issues.push({ rule, section, path });
  if (doc.resourceType !== 'Bundle') add('resource-type', 'V2.7 §6.2.11', '$');
  if (doc.type !== 'message')
    add('bundle-type-message', 'V2.7 §6.2.11', 'Bundle.type');
  const entries: Array<Record<string, any>> = Array.isArray(doc.entry)
    ? doc.entry
    : [];
  const header = entries[0]?.resource;
  if (header?.resourceType !== 'MessageHeader') {
    add('messageheader-first', 'V2.7 §6.2.11', 'Bundle.entry[0]');
  } else {
    if (!GUID_RE.test(String(header.id ?? '')))
      add('header-id-guid', 'V2.7 §6.2.12', 'MessageHeader.id');
    if (!header.eventCoding?.code)
      add('event-coding', 'V2.7 §6.2.12', 'MessageHeader.eventCoding');
  }
  return issues;
}

export function processInbound(
  body: Buffer,
  profileValidator: ProfileValidator = () => [],
  options: ClassifierOptions = {},
): InboundResult {
  let doc: Record<string, any>;
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('not an object');
    doc = parsed;
  } catch {
    return {
      status: 'QUARANTINE',
      reason: 'UNPARSABLE',
      issues: [{ rule: 'json-parse', section: 'V2.7 §3.1', path: '$' }],
    };
  }

  const structural = validateInboundStructure(doc);
  if (structural.length > 0) {
    return {
      status: 'QUARANTINE',
      reason: 'STRUCTURE_INVALID',
      issues: structural,
    };
  }

  const profile = profileValidator(doc);
  if (profile.length > 0) {
    return { status: 'QUARANTINE', reason: 'PROFILE_INVALID', issues: profile };
  }

  const outcome: TransmitOutcome = { kind: 'HTTP', status: 200, body };
  return {
    status: 'MAPPED',
    classified: classifyResponse(outcome, options),
    issues: [],
  };
}
