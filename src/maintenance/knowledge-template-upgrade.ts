import {
  KNOWLEDGE_AWAITING_PLAN_CODE,
  TRAINING_FILE_STATUS,
} from '../modules/ai/ai.constants';
import { KNOWLEDGE_SOURCE_TYPE } from '../modules/ai/ai-training-file.service';
import {
  serializeStoredTemplate,
  upgradeTemplateAnswers,
  type TemplateAnswers,
} from '../modules/ai/knowledge/clinic-knowledge-template';
import { queryCatalogNames } from '../modules/public-discovery/public-discovery.service';

/**
 * Rewrites every stored version 1 clinic knowledge template as version 2:
 * service and doctor notes are linked to the live records, and the sections now
 * read from clinic records are kept as `legacy`. Nothing the owner typed is
 * deleted.
 *
 * It only rewrites the stored body and marks the template PENDING. The worker's
 * sweep (`refreshStaleTemplates`, one template at a time) then re-indexes it, or
 * parks it for a clinic without AI — so this job spends no AI tokens itself.
 *
 * Safe to run again: version 2 bodies are left alone, and a row that changed
 * while it was being upgraded is not overwritten. Only counts are reported,
 * never template text.
 */

export interface Queryable {
  query(sql: string, parameters?: unknown[]): Promise<unknown>;
}

export interface Cipher {
  open(stored: string): string;
  seal(plaintext: string): string;
}

export type UpgradeOutcome =
  | 'would-upgrade'
  | 'upgraded'
  | 'already-current'
  | 'empty'
  /** Being processed right now. Run again later. */
  | 'busy'
  /** Saved or reprocessed while being upgraded. Run again. */
  | 'changed'
  /** Cannot be decrypted or parsed; left untouched. */
  | 'unreadable'
  | 'failed';

export interface NoteCounts {
  linked: number;
  unlinked: number;
}

export interface TemplateUpgradeResult {
  tenantId: string;
  outcome: UpgradeOutcome;
  /** The row's status when read; `WAITING_FOR_AI` for a parked one. */
  status: string;
  serviceNotes?: NoteCounts;
  doctorNotes?: NoteCounts;
  legacyFields?: number;
  /** Error class or code only — a message could quote stored text. */
  error?: string;
}

export interface TemplateUpgradeReport {
  results: TemplateUpgradeResult[];
  outcomes: Partial<Record<UpgradeOutcome, number>>;
  /** Templates already on version 2, by status — how re-indexing is going. */
  currentByStatus: Record<string, number>;
}

export interface TemplateUpgradeOptions {
  apply: boolean;
  tenantId?: string;
}

interface TemplateRow {
  status: string;
  error_code: string | null;
  source_text: string | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function countNotes(
  answers: TemplateAnswers,
  field: string,
  idField: string,
): NoteCounts {
  const rows = answers[field];
  const list = Array.isArray(rows) ? rows : [];
  const linked = list.filter((row) => !!row[idField]).length;
  return { linked, unlinked: list.length - linked };
}

/** The stored body as a version 1 object, or why there is nothing to upgrade. */
function readVersion1(
  cipher: Cipher,
  stored: string | null,
): { v1: Record<string, unknown> } | { outcome: UpgradeOutcome } {
  if (!stored) return { outcome: 'empty' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(cipher.open(stored));
  } catch {
    return { outcome: 'unreadable' };
  }
  if (!isRecord(parsed)) return { outcome: 'unreadable' };
  if (parsed.v === 2) return { outcome: 'already-current' };
  // A version this job does not know must never be rewritten.
  if (parsed.v !== undefined) return { outcome: 'unreadable' };
  return { v1: parsed };
}

async function upgradeOne(
  db: Queryable,
  cipher: Cipher,
  { id, tenantId }: { id: string; tenantId: string },
  apply: boolean,
): Promise<TemplateUpgradeResult | null> {
  const [row] = (await db.query(
    `SELECT status, error_code, source_text
       FROM ai_training_files
      WHERE id = $1 AND "tenantId" = $2`,
    [id, tenantId],
  )) as TemplateRow[];
  if (!row) return null; // deleted since it was listed

  const parked =
    row.status === TRAINING_FILE_STATUS.PENDING &&
    row.error_code === KNOWLEDGE_AWAITING_PLAN_CODE;
  const base = {
    tenantId,
    status: parked ? 'WAITING_FOR_AI' : row.status,
  };
  const read = readVersion1(cipher, row.source_text);
  if ('outcome' in read) return { ...base, outcome: read.outcome };
  if (row.status === TRAINING_FILE_STATUS.PROCESSING) {
    return { ...base, outcome: 'busy' };
  }

  const { answers, legacy } = upgradeTemplateAnswers(
    read.v1,
    await queryCatalogNames(db, tenantId),
  );
  const counts = {
    serviceNotes: countNotes(answers, 'service_notes', 'service_id'),
    doctorNotes: countNotes(answers, 'doctor_notes', 'staff_id'),
    legacyFields: Object.keys(legacy).length,
  };
  if (!apply) return { ...base, ...counts, outcome: 'would-upgrade' };

  // A parked row stays parked: it is indexed when the clinic gets AI.
  const [{ n }] = (await db.query(
    `WITH updated AS (
       UPDATE ai_training_files
          SET source_text = $3, file_size = $4, status = $5, error_code = $6,
              updated_at = now()
        WHERE id = $1 AND "tenantId" = $2 AND source_text = $7
          AND status = $8 AND error_code IS NOT DISTINCT FROM $9
        RETURNING id)
     SELECT count(*)::int AS n FROM updated`,
    [
      id,
      tenantId,
      cipher.seal(serializeStoredTemplate(answers, legacy)),
      Buffer.byteLength(JSON.stringify(answers), 'utf8'),
      TRAINING_FILE_STATUS.PENDING,
      parked ? KNOWLEDGE_AWAITING_PLAN_CODE : null,
      row.source_text,
      row.status,
      row.error_code,
    ],
  )) as Array<{ n: number }>;
  return { ...base, ...counts, outcome: n ? 'upgraded' : 'changed' };
}

export async function upgradeKnowledgeTemplates(
  db: Queryable,
  cipher: Cipher,
  options: TemplateUpgradeOptions,
): Promise<TemplateUpgradeReport> {
  const targets = (await db.query(
    `SELECT f.id, f."tenantId"
       FROM ai_training_files f
       JOIN tenants t ON t.id = f."tenantId" AND t.deleted_at IS NULL
      WHERE f.file_type = $1 AND ($2::uuid IS NULL OR f."tenantId" = $2::uuid)
      ORDER BY f."tenantId"`,
    [KNOWLEDGE_SOURCE_TYPE.TEMPLATE, options.tenantId ?? null],
  )) as Array<{ id: string; tenantId: string }>;

  const report: TemplateUpgradeReport = {
    results: [],
    outcomes: {},
    currentByStatus: {},
  };
  for (const target of targets) {
    let result: TemplateUpgradeResult | null;
    try {
      result = await upgradeOne(db, cipher, target, options.apply);
    } catch (err) {
      // One clinic's problem must not stop the others.
      const e = err as { code?: string; constructor?: { name?: string } };
      result = {
        tenantId: target.tenantId,
        status: 'UNKNOWN',
        outcome: 'failed',
        error: e.code ?? e.constructor?.name ?? 'Error',
      };
    }
    if (!result) continue;
    report.results.push(result);
    report.outcomes[result.outcome] =
      (report.outcomes[result.outcome] ?? 0) + 1;
    if (result.outcome === 'already-current') {
      report.currentByStatus[result.status] =
        (report.currentByStatus[result.status] ?? 0) + 1;
    }
  }
  return report;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Dry run unless `--apply`. Anything unrecognised is refused, never ignored. */
export function parseUpgradeArgs(argv: string[]): TemplateUpgradeOptions {
  let apply = false;
  let dryRun = false;
  let tenantId: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, inline] = argv[i].split('=', 2);
    if (flag === '--apply' && inline === undefined) apply = true;
    else if (flag === '--dry-run' && inline === undefined) dryRun = true;
    else if (flag === '--tenant') {
      tenantId = inline ?? argv[(i += 1)];
      if (!tenantId || !UUID_RE.test(tenantId)) {
        throw new Error('--tenant needs a clinic id (uuid)');
      }
    } else {
      throw new Error(`Unknown argument "${argv[i]}"`);
    }
  }
  if (apply && dryRun) throw new Error('Choose --apply or --dry-run, not both');
  return { apply, tenantId };
}

const notes = (label: string, c?: NoteCounts) =>
  c ? ` ${label}=${c.linked} linked/${c.unlinked} unlinked` : '';

/** The printable report: ids, statuses and counts only. */
export function formatUpgradeReport(report: TemplateUpgradeReport): string {
  const lines = report.results
    .filter((r) => r.outcome !== 'already-current')
    .map(
      (r) =>
        `${r.tenantId} ${r.outcome} status=${r.status}` +
        notes('serviceNotes', r.serviceNotes) +
        notes('doctorNotes', r.doctorNotes) +
        (r.legacyFields === undefined
          ? ''
          : ` legacyFields=${r.legacyFields}`) +
        (r.error ? ` error=${r.error}` : ''),
    );
  const pairs = (o: Record<string, number | undefined>) =>
    Object.entries(o)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ') || 'none';
  lines.push(
    `Templates: ${report.results.length} (${pairs(report.outcomes)})`,
    `Already current, by status: ${pairs(report.currentByStatus)}`,
  );
  return lines.join('\n');
}
