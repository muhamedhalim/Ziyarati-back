import {
  APP_URL_TOKEN,
  LibraryButtonDef,
  LibraryCategory,
  LibraryCategoryRationale,
  LibraryGroup,
  LibraryLanguage,
  LibraryOccasion,
  LibraryTemplateDef,
} from './template-library.types';

/**
 * Authoring helpers for the catalog: one FAMILY = one message, written once
 * per language. `expandFamily` turns it into the per-language catalog entries
 * (each its own Meta template: same purpose, own name/language/review).
 *
 * Marketing entries get the opt-out footer and a leading "stop" quick reply
 * automatically — a marketing message without an opt-out is exactly what Meta
 * pauses templates for — so authors cannot forget it.
 */

export const OPT_OUT_FOOTER: Record<LibraryLanguage, string> = {
  ar: 'للإيقاف أرسل: إيقاف',
  en: 'Reply Stop to unsubscribe',
};

export const STOP_TEXT: Record<LibraryLanguage, string> = {
  ar: 'إيقاف',
  en: 'Stop',
};

export const call = (lang: LibraryLanguage): LibraryButtonDef => ({
  type: 'PHONE_NUMBER',
  text: lang === 'ar' ? 'اتصل بالعيادة' : 'Call the clinic',
  fill: 'clinic_phone',
});

/** A static link the clinic supplies at adoption (offer page, booking page, review page). */
export const link = (text: string): LibraryButtonDef => ({
  type: 'URL',
  text,
  fill: 'offer_url',
});

export const reply = (text: string): LibraryButtonDef => ({
  type: 'QUICK_REPLY',
  text,
});

/** The per-patient reschedule link (dynamic `{{1}}` = the action secret). */
export const rescheduleLink = (text: string): LibraryButtonDef => ({
  type: 'URL',
  text,
  url: `${APP_URL_TOKEN}/appointment-action/{{1}}`,
  urlExample: `${APP_URL_TOKEN}/appointment-action/Ab3dEfGh1jKlMnOpQrStUvWxYz0123456789_-aBcD`,
});

export interface FamilyVariant {
  header?: string;
  body: string;
  examples: string[];
  /** Without the stop button — added for marketing. */
  buttons: LibraryButtonDef[];
  /** Overrides the marketing opt-out footer (rarely needed). */
  footer?: string;
}

export interface FamilySpec {
  family: string;
  group: LibraryGroup;
  category: LibraryCategory;
  rationale: LibraryCategoryRationale;
  title: Record<LibraryLanguage, string>;
  description: Record<LibraryLanguage, string>;
  mapping: Record<string, string>;
  occasion?: LibraryOccasion;
  /** Legacy dictionary key (original six only). */
  purposeKey?: string;
  /** Overrides for the original six, whose key/name were shipped before families existed. */
  arKey?: string;
  arName?: string;
  versions?: Partial<Record<LibraryLanguage, number>>;
  ar: FamilyVariant;
  en: FamilyVariant;
}

const QUICK_FIRST = (a: LibraryButtonDef, b: LibraryButtonDef) =>
  Number(a.type !== 'QUICK_REPLY') - Number(b.type !== 'QUICK_REPLY');

export function expandFamily(spec: FamilySpec): LibraryTemplateDef[] {
  return (['ar', 'en'] as const).map((lang) => {
    const v = spec[lang];
    const marketing = spec.category === 'MARKETING';
    const buttons = [
      ...(marketing ? [reply(STOP_TEXT[lang])] : []),
      ...v.buttons,
    ].sort(QUICK_FIRST);
    const footer = v.footer ?? (marketing ? OPT_OUT_FOOTER[lang] : undefined);
    const key =
      lang === 'ar' ? (spec.arKey ?? spec.family) : `${spec.family}_en`;
    const name =
      lang === 'ar'
        ? (spec.arName ?? `${spec.family}_ar`)
        : `${spec.family}_en`;
    return {
      key,
      family: spec.family,
      version: spec.versions?.[lang] ?? 1,
      name,
      language: lang,
      group: spec.group,
      proposedCategory: spec.category,
      title: spec.title,
      description: spec.description,
      purposeKey: spec.purposeKey ?? spec.family,
      ...(v.header ? { header: v.header } : {}),
      body: v.body,
      bodyExamples: v.examples,
      ...(footer ? { footer } : {}),
      buttons,
      defaultMapping: { ...spec.mapping },
      categoryRationale: spec.rationale,
      ...(spec.occasion ? { occasion: spec.occasion } : {}),
    };
  });
}

/** Fictional samples reused across entries — never a real patient or clinic. */
export const EX = {
  ar: {
    name: 'سارة',
    clinic: 'عيادة الأمل',
    date: 'الأحد، 12 أكتوبر 2026',
    time: '5:30 م',
    doctor: 'د. خالد',
  },
  en: {
    name: 'Sarah',
    clinic: 'Al Amal Clinic',
    date: 'Sunday, 12 October 2026',
    time: '5:30 PM',
    doctor: 'Dr. Khalid',
  },
} as const;
