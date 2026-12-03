import { AppError, ErrorCode } from '../../../common/errors';

/**
 * The clinic knowledge template: the structured questionnaire a clinic owner
 * fills in on /app/ai → Knowledge with the information that exists NOWHERE else
 * in their records. Services, prices, doctors, branches, hours, specialties and
 * insurers are read live by the assistant's tools and are not asked for here.
 *
 * The backend owns the STRUCTURE (section/field ids, types, limits) because it
 * validates answers, computes completion and renders the answers into the text
 * that is chunked and embedded. The frontend owns the COPY (labels, help text,
 * examples — EN + AR) keyed by these same ids.
 *
 * Rendering is retrieval-oriented: every section becomes its own document and
 * every list item (one service note, one doctor note, one FAQ) becomes its own
 * document, each prefixed with what it is. A question about "preparing for the
 * cleaning" then matches the one note instead of a 500-token blob of everything.
 * Labels are English; the assistant answers in the user's language regardless.
 *
 * VERSIONS. Version 1 also asked for the data now read live. A stored version 1
 * is upgraded on read (`upgradeTemplateAnswers`): custom notes are carried to
 * the matching live service or doctor, and the rest is kept as `legacy` — still
 * stored, never indexed. Nothing the owner typed is deleted by the upgrade.
 */

export type TemplateFieldType = 'text' | 'textarea' | 'list';

/** The live record a note list is about. */
export type CatalogKind = 'service' | 'doctor';

export interface ClinicCatalogEntry {
  id: string;
  name: string;
}

/** The services and doctors the assistant can currently present. */
export interface ClinicCatalog {
  services: ClinicCatalogEntry[];
  doctors: ClinicCatalogEntry[];
}

export const EMPTY_CATALOG: ClinicCatalog = { services: [], doctors: [] };

export interface TemplateItemField {
  id: string;
  label: string;
  maxLength: number;
  /** The item's heading (exactly one per list). */
  primary?: boolean;
}

export interface TemplateField {
  id: string;
  label: string;
  type: TemplateFieldType;
  maxLength?: number;
  maxItems?: number;
  itemFields?: TemplateItemField[];
  /**
   * Each row is about one live record, whose id is kept in `row[idField]`. A row
   * is indexed only while that id names a record in the catalog, and under the
   * record's CURRENT name. The primary item field holds the name as picked, for
   * display and for re-linking.
   */
  ref?: { kind: CatalogKind; idField: string };
}

export interface TemplateSection {
  id: string;
  title: string;
  fields: TemplateField[];
}

const A = (id: string, label: string, maxLength = 4000): TemplateField => ({
  id,
  label,
  type: 'textarea',
  maxLength,
});

const NOTE_MAX_LENGTH = 4000;

/** A list of free-text notes, each about one live service or doctor. */
const notes = (
  id: string,
  label: string,
  maxItems: number,
  ref: NonNullable<TemplateField['ref']>,
  notesLabel: string,
): TemplateField => ({
  id,
  label,
  type: 'list',
  maxItems,
  ref,
  itemFields: [
    { id: ref.kind, label, maxLength: 200, primary: true },
    { id: 'notes', label: notesLabel, maxLength: NOTE_MAX_LENGTH },
  ],
});

export const CLINIC_KNOWLEDGE_TEMPLATE: readonly TemplateSection[] = [
  {
    id: 'about',
    title: 'About the clinic',
    fields: [A('description', 'About the clinic', 3000)],
  },
  {
    id: 'service_notes',
    title: 'Service notes',
    fields: [
      notes(
        'service_notes',
        'Service',
        150,
        { kind: 'service', idField: 'service_id' },
        'Preparation, requirements and extra details',
      ),
    ],
  },
  {
    id: 'doctor_notes',
    title: 'Doctor notes',
    fields: [
      notes(
        'doctor_notes',
        'Doctor',
        100,
        { kind: 'doctor', idField: 'staff_id' },
        'Qualifications, experience and languages',
      ),
    ],
  },
  {
    id: 'policies',
    title: 'Booking policies',
    fields: [
      A('booking_policy', 'Booking policy'),
      A('modification_policy', 'Rescheduling policy'),
      A('cancellation_policy', 'Cancellation policy'),
      A('late_policy', 'Late arrival and no-show policy'),
      A('refund_policy', 'Refund policy'),
    ],
  },
  {
    id: 'payments',
    title: 'Payments and insurance',
    fields: [
      A('payment_methods', 'Accepted payment methods', 1500),
      A('insurance', 'Insurance details', 3000),
    ],
  },
  {
    id: 'offers',
    title: 'Offers and discounts',
    fields: [A('offers', 'Current offers and discounts')],
  },
  {
    id: 'faqs',
    title: 'Frequently asked questions',
    fields: [
      {
        id: 'faqs',
        label: 'FAQ',
        type: 'list',
        maxItems: 150,
        itemFields: [
          { id: 'question', label: 'Question', maxLength: 500, primary: true },
          { id: 'answer', label: 'Answer', maxLength: 3000 },
        ],
      },
    ],
  },
  {
    id: 'reception',
    title: 'Receiving patients',
    fields: [
      A('reception_instructions', 'How patients are received'),
      A(
        'arrival_instructions',
        'What patients should bring or know before arriving',
      ),
      A('reception_hours', 'Reception and phone hours', 1000),
    ],
  },
  {
    id: 'escalation',
    title: 'Limits and escalation',
    fields: [
      A('unavailable_services', 'Services the clinic does not offer'),
      A('escalation_rules', 'Requests that must go to a staff member'),
    ],
  },
  {
    id: 'style',
    title: 'Communication style',
    fields: [A('tone', 'Preferred tone and style of communication', 2000)],
  },
  {
    id: 'additional',
    title: 'Additional information',
    fields: [A('additional_info', 'Anything else patients ask about', 8000)],
  },
];

/** Answers as stored: scalar fields map to a string, list fields to rows. */
export type TemplateAnswers = Record<
  string,
  string | Array<Record<string, string>>
>;

/** What an upgraded template keeps from version 1, exactly as it was stored. */
export type LegacyTemplateAnswers = Record<string, unknown>;

export interface StoredTemplate {
  /** The version found in storage (1 until re-saved or upgraded). */
  version: 1 | 2;
  answers: TemplateAnswers;
  legacy: LegacyTemplateAnswers;
}

/** Total serialized size cap for one clinic's answers. */
export const MAX_TEMPLATE_BYTES = 400_000;

const FIELD_INDEX = new Map(
  CLINIC_KNOWLEDGE_TEMPLATE.flatMap((s) => s.fields.map((f) => [f.id, f])),
);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const clean = (v: unknown): string =>
  typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : '';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function invalid(message: string): AppError {
  return new AppError(ErrorCode.BAD_REQUEST, { message });
}

function normalizeRow(
  field: TemplateField,
  raw: unknown,
): Record<string, string> {
  const key = field.id;
  if (!isRecord(raw)) throw invalid(`"${key}" entries must be objects`);
  const row: Record<string, string> = {};
  for (const [itemKey, itemValue] of Object.entries(raw)) {
    const isRef = itemKey === field.ref?.idField;
    const itemField = field.itemFields?.find((f) => f.id === itemKey);
    if (!itemField && !isRef) {
      throw invalid(`Unknown field "${key}.${itemKey}"`);
    }
    if (
      itemValue !== null &&
      itemValue !== undefined &&
      typeof itemValue !== 'string'
    ) {
      throw invalid(`"${key}.${itemKey}" must be text`);
    }
    const text = clean(itemValue);
    if (!text) continue;
    if (!itemField) {
      // The link to a live record. Existence is NOT checked: a record that has
      // since been deactivated must not stop the owner saving everything else.
      if (!UUID_RE.test(text)) {
        throw invalid(`"${key}.${itemKey}" must be an id`);
      }
      row[itemKey] = text.toLowerCase();
      continue;
    }
    if (text.length > itemField.maxLength) {
      throw invalid(
        `"${key}.${itemKey}" exceeds ${itemField.maxLength} characters`,
      );
    }
    row[itemKey] = text;
  }
  return row;
}

/**
 * Validates and normalises submitted answers. Unknown fields, wrong shapes and
 * over-long values are rejected (never silently truncated), empty values are
 * dropped, list rows with nothing filled are dropped.
 */
export function normalizeTemplateAnswers(input: unknown): TemplateAnswers {
  if (!isRecord(input)) throw invalid('answers must be an object');
  const out: TemplateAnswers = {};
  for (const [key, value] of Object.entries(input)) {
    const field = FIELD_INDEX.get(key);
    if (!field) throw invalid(`Unknown template field "${key}"`);
    if (field.type === 'list') {
      if (value === null || value === undefined) continue;
      if (!Array.isArray(value)) throw invalid(`"${key}" must be a list`);
      if (value.length > (field.maxItems ?? 100)) {
        throw invalid(`"${key}" allows at most ${field.maxItems} entries`);
      }
      const rows = value
        .map((raw) => normalizeRow(field, raw))
        .filter((row) => Object.keys(row).length > 0);
      if (rows.length) out[key] = rows;
      continue;
    }
    if (value !== null && value !== undefined && typeof value !== 'string') {
      throw invalid(`"${key}" must be text`);
    }
    const text = clean(value);
    if (text.length > (field.maxLength ?? 4000)) {
      throw invalid(`"${key}" exceeds ${field.maxLength} characters`);
    }
    if (text) out[key] = text;
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_TEMPLATE_BYTES) {
    throw invalid('The template is too large');
  }
  return out;
}

/**
 * Reads STORED answers. Unlike `normalizeTemplateAnswers` it never throws: a
 * field this version does not know, or a value of the wrong shape, is skipped on
 * its own, so one odd entry can never blank a clinic's whole template.
 */
function readStoredAnswers(stored: unknown): TemplateAnswers {
  if (!isRecord(stored)) return {};
  const out: TemplateAnswers = {};
  for (const [key, value] of Object.entries(stored)) {
    const field = FIELD_INDEX.get(key);
    if (!field) continue;
    if (field.type !== 'list') {
      const text = clean(value);
      if (text) out[key] = text;
      continue;
    }
    if (!Array.isArray(value)) continue;
    const known = new Set(field.itemFields?.map((f) => f.id));
    if (field.ref) known.add(field.ref.idField);
    const rows = value
      .filter(isRecord)
      .map((raw) => {
        const row: Record<string, string> = {};
        for (const [itemKey, itemValue] of Object.entries(raw)) {
          const text = known.has(itemKey) ? clean(itemValue) : '';
          if (text) row[itemKey] = text;
        }
        return row;
      })
      .filter((row) => Object.keys(row).length > 0);
    if (rows.length) out[key] = rows;
  }
  return out;
}

const HONORIFIC_RE =
  /^(?:(?:dr|doctor)(?:\.\s*|\s+)|د\s*[./]\s*|(?:ال)?دكتور[ةه]?\s+)/;

function nameKey(name: string, kind: CatalogKind): string {
  const key = name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  return kind === 'doctor' ? key.replace(HONORIFIC_RE, '') : key;
}

/** Typed name → record id. A name shared by two records links to neither. */
function nameMatcher(
  entries: ClinicCatalogEntry[],
  kind: CatalogKind,
): (name: string) => string | undefined {
  const byName = new Map<string, string | null>();
  for (const entry of entries) {
    const key = nameKey(entry.name, kind);
    byName.set(key, byName.has(key) ? null : entry.id);
  }
  return (name) => byName.get(nameKey(name, kind)) ?? undefined;
}

/** Version 1 rows → note rows, for the rows that carry something no record holds. */
function carryNotes(
  rows: unknown,
  fieldId: 'service_notes' | 'doctor_notes',
  catalog: ClinicCatalog,
  parts: ReadonlyArray<{ from: string; prefix: string }>,
): Array<Record<string, string>> {
  const ref = FIELD_INDEX.get(fieldId)?.ref;
  if (!ref || !Array.isArray(rows)) return [];
  const match = nameMatcher(
    ref.kind === 'service' ? catalog.services : catalog.doctors,
    ref.kind,
  );
  const out: Array<Record<string, string>> = [];
  for (const raw of rows.filter(isRecord)) {
    const text = parts
      .map(({ from, prefix }) =>
        clean(raw[from]) ? `${prefix}${clean(raw[from])}` : '',
      )
      .filter(Boolean)
      .join('\n')
      .slice(0, NOTE_MAX_LENGTH);
    if (!text) continue;
    const name = clean(raw.name);
    const id = name ? match(name) : undefined;
    const row: Record<string, string> = { notes: text };
    if (name) row[ref.kind] = name;
    if (id) row[ref.idField] = id;
    out.push(row);
  }
  return out;
}

/**
 * Version 1 → version 2, without losing anything: fields that still exist are
 * copied; service descriptions/preparation and doctor qualifications/experience
 * become notes linked by name to the live record (unlinked when no single record
 * matches); every field that no longer exists is kept as it was in `legacy`.
 */
export function upgradeTemplateAnswers(
  v1: unknown,
  catalog: ClinicCatalog,
): { answers: TemplateAnswers; legacy: LegacyTemplateAnswers } {
  if (!isRecord(v1)) return { answers: {}, legacy: {} };
  const answers = readStoredAnswers(v1);
  const legacy: LegacyTemplateAnswers = Object.fromEntries(
    Object.entries(v1).filter(([key]) => !FIELD_INDEX.has(key)),
  );
  const serviceNotes = carryNotes(v1.services, 'service_notes', catalog, [
    { from: 'description', prefix: '' },
    { from: 'requirements', prefix: 'Preparation: ' },
  ]);
  if (serviceNotes.length) answers.service_notes = serviceNotes;
  const doctorNotes = carryNotes(v1.doctors, 'doctor_notes', catalog, [
    { from: 'qualifications', prefix: 'Qualifications: ' },
    { from: 'experience', prefix: 'Experience: ' },
  ]);
  if (doctorNotes.length) answers.doctor_notes = doctorNotes;
  return { answers, legacy };
}

/**
 * Parses a decrypted template body of either version. `catalog` is only used to
 * link the notes of a version 1 body. A body that is not JSON reads as empty.
 */
export function readStoredTemplate(
  json: string | null | undefined,
  catalog: ClinicCatalog = EMPTY_CATALOG,
): StoredTemplate {
  const empty: StoredTemplate = { version: 2, answers: {}, legacy: {} };
  if (!json) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return empty;
  }
  if (isRecord(parsed) && parsed.v === 2) {
    return {
      version: 2,
      answers: readStoredAnswers(parsed.answers),
      legacy: isRecord(parsed.legacy) ? parsed.legacy : {},
    };
  }
  return { version: 1, ...upgradeTemplateAnswers(parsed, catalog) };
}

export function serializeStoredTemplate(
  answers: TemplateAnswers,
  legacy: LegacyTemplateAnswers,
): string {
  return JSON.stringify({ v: 2, answers, legacy });
}

/** True when what gets indexed depends on live records (so can change without a save). */
export function hasLinkedNotes(answers: TemplateAnswers): boolean {
  return [...FIELD_INDEX.values()].some(({ id, ref }) => {
    const rows = answers[id];
    return !!ref && Array.isArray(rows) && rows.some((r) => !!r[ref.idField]);
  });
}

export interface TemplateCompletion {
  percent: number;
  filled: number;
  total: number;
  sections: Array<{ id: string; filled: number; total: number }>;
}

/** Share of template fields answered (a list counts once it has one entry). */
export function templateCompletion(
  answers: TemplateAnswers,
): TemplateCompletion {
  let filled = 0;
  let total = 0;
  const sections = CLINIC_KNOWLEDGE_TEMPLATE.map((section) => {
    let sFilled = 0;
    for (const field of section.fields) {
      const v = answers[field.id];
      if (Array.isArray(v) ? v.length > 0 : !!v) sFilled += 1;
    }
    filled += sFilled;
    total += section.fields.length;
    return { id: section.id, filled: sFilled, total: section.fields.length };
  });
  return {
    percent: total ? Math.round((filled / total) * 100) : 0,
    filled,
    total,
    sections,
  };
}

/** One list row as a document, or null when it must not be indexed. */
function renderRow(
  section: TemplateSection,
  field: TemplateField,
  row: Record<string, string>,
  catalog: ClinicCatalog,
): string | null {
  const primary = field.itemFields?.find((f) => f.primary);
  const lines = (field.itemFields ?? [])
    .filter((f) => !f.primary && row[f.id])
    .map((f) => `${f.label}: ${row[f.id]}`);
  let title = primary ? row[primary.id] : undefined;
  if (field.ref) {
    // Unlinked, deleted, deactivated or no longer offered → not indexed.
    const { kind, idField } = field.ref;
    const entries = kind === 'service' ? catalog.services : catalog.doctors;
    title = entries.find((e) => e.id.toLowerCase() === row[idField])?.name;
    if (!title || !lines.length) return null;
  }
  const heading = title ? `${field.label}: ${title}` : field.label;
  return [`Clinic knowledge — ${section.title}`, heading, ...lines].join('\n');
}

/**
 * Renders answers into self-describing documents for chunking. Each document
 * carries its own heading so a chunk cut from it still says what it is about.
 * Only `answers` is rendered: legacy version 1 fields never reach the index.
 */
export function renderTemplateDocuments(
  answers: TemplateAnswers,
  catalog: ClinicCatalog = EMPTY_CATALOG,
): string[] {
  const docs: string[] = [];
  for (const section of CLINIC_KNOWLEDGE_TEMPLATE) {
    const scalarLines: string[] = [];
    for (const field of section.fields) {
      const value = answers[field.id];
      if (field.type === 'list') {
        for (const row of Array.isArray(value) ? value : []) {
          const doc = renderRow(section, field, row, catalog);
          if (doc) docs.push(doc);
        }
      } else if (typeof value === 'string' && value) {
        scalarLines.push(`${field.label}: ${value}`);
      }
    }
    if (scalarLines.length) {
      docs.push(
        [`Clinic knowledge — ${section.title}`, ...scalarLines].join('\n'),
      );
    }
  }
  return docs;
}

/** The structure the frontend renders (copy is looked up client-side by id). */
export function templateStructure() {
  return CLINIC_KNOWLEDGE_TEMPLATE.map((s) => ({
    id: s.id,
    fields: s.fields.map((f) => ({
      id: f.id,
      type: f.type,
      maxLength: f.maxLength ?? null,
      maxItems: f.maxItems ?? null,
      ref: f.ref ?? null,
      itemFields: f.itemFields?.map((i) => ({
        id: i.id,
        maxLength: i.maxLength,
        primary: !!i.primary,
      })),
    })),
  }));
}
