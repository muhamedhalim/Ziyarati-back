/**
 * Outbound pre-persistence structural validator (spec 020, task T076; research R-19, V2.7 §6.2.11-§6.2.12).
 * An invalid bundle is never persisted or sent: the ledger service calls `assertOutboundValid` first.
 * Profile rules (the Profiles Excel, MISS-01) are not part of this validator: task T205.
 */

export interface ValidationIssue {
  rule: string;
  /** V2.7 section the rule comes from. */
  section: string;
  path: string;
}

export class OutboundInvalidError extends Error {
  constructor(readonly issues: ValidationIssue[]) {
    super(
      `Outbound bundle is invalid: ${issues.map((i) => `${i.rule}@${i.path}`).join(', ')}`,
    );
    this.name = 'OutboundInvalidError';
  }
}

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSTANT_ZONE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

type Json = Record<string, any>;

function findEmpty(value: unknown, path: string, out: string[]): void {
  if (value === null || value === undefined || value === '') {
    out.push(path);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) out.push(path);
    value.forEach((v, i) => findEmpty(v, `${path}[${i}]`, out));
    return;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Json);
    if (entries.length === 0) out.push(path);
    for (const [k, v] of entries) findEmpty(v, `${path}.${k}`, out);
  }
}

export function validateOutboundStructure(bundle: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const add = (rule: string, section: string, path: string) =>
    issues.push({ rule, section, path });

  if (!bundle || typeof bundle !== 'object') {
    return [{ rule: 'bundle-missing', section: 'V2.7 §6.2.11', path: '$' }];
  }
  const b = bundle as Json;
  if (b.resourceType !== 'Bundle') add('resource-type', 'V2.7 §6.2.11', '$');
  if (!GUID_RE.test(String(b.id ?? '')))
    add('bundle-id-guid', 'V2.7 §6.2.11', 'Bundle.id');
  if (b.type !== 'message')
    add('bundle-type-message', 'V2.7 §6.2.11', 'Bundle.type');
  if (!INSTANT_ZONE_RE.test(String(b.timestamp ?? ''))) {
    add('timestamp-with-zone', 'V2.7 §6.2.11', 'Bundle.timestamp');
  }

  const entries: Json[] = Array.isArray(b.entry) ? b.entry : [];
  if (entries.length < 2) add('entries-present', 'V2.7 §6.2.5', 'Bundle.entry');
  const header = entries[0]?.resource as Json | undefined;
  if (header?.resourceType !== 'MessageHeader') {
    add('messageheader-first', 'V2.7 §6.2.11', 'Bundle.entry[0]');
  } else {
    if (!GUID_RE.test(String(header.id ?? '')))
      add('header-id-guid', 'V2.7 §6.2.12', 'MessageHeader.id');
    if (!header.eventCoding?.code)
      add('event-coding', 'V2.7 §6.2.12', 'MessageHeader.eventCoding');
    if (!header.sender?.identifier?.value)
      add('sender', 'V2.7 §6.2.12', 'MessageHeader.sender');
    if (!header.destination?.[0]?.receiver?.identifier?.value)
      add('destination', 'V2.7 §6.2.12', 'MessageHeader.destination');
    if (!header.source?.endpoint)
      add('source-endpoint', 'V2.7 §6.2.12', 'MessageHeader.source');
    if (!Array.isArray(header.focus) || header.focus.length === 0)
      add('focus', 'V2.7 §6.2.12', 'MessageHeader.focus');
  }

  const fullUrls = new Set<string>();
  entries.forEach((e, i) => {
    if (!e.fullUrl || typeof e.fullUrl !== 'string') {
      add('fullurl', 'V2.7 §6.2.11', `Bundle.entry[${i}].fullUrl`);
    } else {
      if (fullUrls.has(e.fullUrl))
        add('fullurl-unique', 'V2.7 §6.2.11', `Bundle.entry[${i}].fullUrl`);
      fullUrls.add(e.fullUrl);
    }
  });

  for (const f of Array.isArray(header?.focus) ? header!.focus : []) {
    if (f?.reference && !fullUrls.has(f.reference)) {
      add('focus-resolves', 'V2.7 §6.2.12', 'MessageHeader.focus');
    }
  }

  const empties: string[] = [];
  findEmpty(b, 'Bundle', empties);
  for (const p of empties) add('no-empty-element', 'V2.7 §3.1', p);

  return issues;
}

/** Throws `OutboundInvalidError` when any structural rule fails. */
export function assertOutboundValid(bundle: unknown): void {
  const issues = validateOutboundStructure(bundle);
  if (issues.length > 0) throw new OutboundInvalidError(issues);
}
