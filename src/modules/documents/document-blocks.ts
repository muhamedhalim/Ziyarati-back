/**
 * Spec 014 (Clinic Platform Completion) — T021. The abstract content a
 * `DocumentTemplate` produces: LAYOUT only, no domain semantics. A concrete
 * template (invoice — T091, report export — T178) turns its own domain data
 * into this shape; `DocumentRendererService` turns this shape into a PDF,
 * and never has to know what an "invoice" or a "report" is.
 */
export type DocumentBlock =
  | { type: 'heading'; text: string }
  | { type: 'text'; text: string }
  | { type: 'keyValue'; rows: { label: string; value: string }[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'spacer' }
  // Both languages side by side, whatever the document's locale (a Saudi tax invoice must carry
  // Arabic). Text wraps; values may be in either script.
  | { type: 'bilingualTitle'; ar: string; en: string }
  | { type: 'bilingualRows'; rows: { en: string; ar: string; value: string }[] }
  | {
      type: 'bilingualTable';
      /** `width` is a share of the page; the shares add up to 1. */
      columns: { en: string; ar: string; width: number }[];
      rows: string[][];
    }
  | { type: 'qr'; value: string; caption: { en: string; ar: string } };

/**
 * `render(template, data, locale)` calls `template.toBlocks(data, locale)`
 * to get the locale-resolved content, per contracts/internal-seams.md §7.
 */
export interface DocumentTemplate {
  /** `receipt` is an 80 mm roll, one page as long as its content. Default A4. */
  readonly page?: 'a4' | 'receipt';
  toBlocks(data: unknown, locale: 'ar' | 'en'): DocumentBlock[];
}
