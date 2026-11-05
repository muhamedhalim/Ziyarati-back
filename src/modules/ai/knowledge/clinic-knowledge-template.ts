import { AppError, ErrorCode } from '../../../common/errors';

/**
 * The clinic knowledge template: the structured questionnaire a clinic owner
 * fills in on /app/ai → Knowledge so the assistant understands the clinic.
 *
 * The backend owns the STRUCTURE (section/field ids, types, limits) because it
 * validates answers, computes completion and renders the answers into the text
 * that is chunked and embedded. The frontend owns the COPY (labels, help text,
 * examples — EN + AR) keyed by these same ids.
 *
 * Rendering is retrieval-oriented: every section becomes its own document and
 * every list item (one service, one doctor, one FAQ) becomes its own document,
 * each prefixed with what it is. A question about "the cleaning price" then
 * matches the one service document instead of a 500-token blob of everything.
 * Labels are English; the assistant answers in the user's language regardless.
 */

export type TemplateFieldType = 'text' | 'textarea' | 'list';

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
}

export interface TemplateSection {
  id: string;
  title: string;
  fields: TemplateField[];
}

const T = (id: string, label: string, maxLength = 300): TemplateField => ({
  id,
  label,
  type: 'text',
  maxLength,
});
const A = (id: string, label: string, maxLength = 4000): TemplateField => ({
  id,
  label,
  type: 'textarea',
  maxLength,
});

export const CLINIC_KNOWLEDGE_TEMPLATE: readonly TemplateSection[] = [
  {
    id: 'basics',
    title: 'Clinic overview',
    fields: [
      T('clinic_name', 'Clinic name', 200),
      A('description', 'About the clinic', 3000),
      A('specialties', 'Specialties', 1500),
      A('branches', 'Branches and addresses', 3000),
      A('contact', 'Contact details', 1000),
    ],
  },
  {
    id: 'services',
    title: 'Services',
    fields: [
      {
        id: 'services',
        label: 'Service',
        type: 'list',
        maxItems: 150,
        itemFields: [
          { id: 'name', label: 'Service', maxLength: 200, primary: true },
          { id: 'description', label: 'Description', maxLength: 1500 },
          { id: 'price', label: 'Price', maxLength: 200 },
          { id: 'duration', label: 'Duration', maxLength: 200 },
          { id: 'requirements', label: 'Requirements and preparation', maxLength: 1500 },
        ],
      },
    ],
  },
  {
    id: 'doctors',
    title: 'Doctors',
    fields: [
      {
        id: 'doctors',
        label: 'Doctor',
        type: 'list',
        maxItems: 100,
        itemFields: [
          { id: 'name', label: 'Doctor', maxLength: 200, primary: true },
          { id: 'specialty', label: 'Specialty', maxLength: 300 },
          { id: 'qualifications', label: 'Qualifications', maxLength: 1500 },
          { id: 'experience', label: 'Experience', maxLength: 1000 },
          { id: 'hours', label: 'Working hours', maxLength: 600 },
        ],
      },
    ],
  },
  {
    id: 'hours',
    title: 'Working hours',
    fields: [
      A('working_hours', 'Operating hours', 1500),
      A('holidays', 'Holidays and closures', 1500),
      A('reception_hours', 'Reception and phone hours', 1000),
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
    ],
  },
  {
    id: 'payments',
    title: 'Payments and insurance',
    fields: [
      A('payment_methods', 'Accepted payment methods', 1500),
      A('insurance', 'Accepted insurance providers', 3000),
    ],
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
      A('arrival_instructions', 'What patients should bring or know before arriving'),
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

/** Total serialized size cap for one clinic's answers. */
export const MAX_TEMPLATE_BYTES = 400_000;

const FIELD_INDEX = new Map(
  CLINIC_KNOWLEDGE_TEMPLATE.flatMap((s) => s.fields.map((f) => [f.id, f])),
);

const clean = (v: unknown): string =>
  typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : '';

function invalid(message: string): AppError {
  return new AppError(ErrorCode.BAD_REQUEST, { message });
}

/**
 * Validates and normalises submitted answers. Unknown fields, wrong shapes and
 * over-long values are rejected (never silently truncated), empty values are
 * dropped, list rows with nothing filled are dropped.
 */
export function normalizeTemplateAnswers(input: unknown): TemplateAnswers {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('answers must be an object');
  }
  const out: TemplateAnswers = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const field = FIELD_INDEX.get(key);
    if (!field) throw invalid(`Unknown template field "${key}"`);
    if (field.type === 'list') {
      if (value === null || value === undefined) continue;
      if (!Array.isArray(value)) throw invalid(`"${key}" must be a list`);
      if (value.length > (field.maxItems ?? 100)) {
        throw invalid(`"${key}" allows at most ${field.maxItems} entries`);
      }
      const rows: Array<Record<string, string>> = [];
      for (const raw of value) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw invalid(`"${key}" entries must be objects`);
        }
        const row: Record<string, string> = {};
        for (const [itemKey, itemValue] of Object.entries(
          raw as Record<string, unknown>,
        )) {
          const itemField = field.itemFields?.find((f) => f.id === itemKey);
          if (!itemField) throw invalid(`Unknown field "${key}.${itemKey}"`);
          if (itemValue !== null && itemValue !== undefined && typeof itemValue !== 'string') {
            throw invalid(`"${key}.${itemKey}" must be text`);
          }
          const text = clean(itemValue);
          if (text.length > itemField.maxLength) {
            throw invalid(
              `"${key}.${itemKey}" exceeds ${itemField.maxLength} characters`,
            );
          }
          if (text) row[itemKey] = text;
        }
        if (Object.keys(row).length) rows.push(row);
      }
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

export interface TemplateCompletion {
  percent: number;
  filled: number;
  total: number;
  sections: Array<{ id: string; filled: number; total: number }>;
}

/** Share of template fields answered (a list counts once it has one entry). */
export function templateCompletion(answers: TemplateAnswers): TemplateCompletion {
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

/**
 * Renders answers into self-describing documents for chunking. Each document
 * carries its own heading so a chunk cut from it still says what it is about.
 */
export function renderTemplateDocuments(answers: TemplateAnswers): string[] {
  const docs: string[] = [];
  for (const section of CLINIC_KNOWLEDGE_TEMPLATE) {
    const scalarLines: string[] = [];
    for (const field of section.fields) {
      const value = answers[field.id];
      if (field.type === 'list') {
        for (const row of Array.isArray(value) ? value : []) {
          const primary = field.itemFields?.find((f) => f.primary);
          const heading = primary && row[primary.id]
            ? `${field.label}: ${row[primary.id]}`
            : field.label;
          const lines = (field.itemFields ?? [])
            .filter((f) => !f.primary && row[f.id])
            .map((f) => `${f.label}: ${row[f.id]}`);
          docs.push(
            [`Clinic knowledge — ${section.title}`, heading, ...lines].join('\n'),
          );
        }
      } else if (typeof value === 'string' && value) {
        scalarLines.push(`${field.label}: ${value}`);
      }
    }
    if (scalarLines.length) {
      docs.push([`Clinic knowledge — ${section.title}`, ...scalarLines].join('\n'));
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
      itemFields: f.itemFields?.map((i) => ({
        id: i.id,
        maxLength: i.maxLength,
        primary: !!i.primary,
      })),
    })),
  }));
}
