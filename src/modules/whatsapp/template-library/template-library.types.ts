/**
 * Types of the WhatsApp template library catalog. Kept apart from the data
 * (`template-library.entries.ts`) and the builder (`template-library.catalog.ts`)
 * so neither has to import the other.
 */

/** Placeholder in a link that is replaced with the app's public base URL at adoption. */
export const APP_URL_TOKEN = '__APP_URL__';

/**
 * The Meta category we PROPOSE. Meta decides the final one; everything
 * downstream (consent gating, UI) follows the category Meta reports back.
 * AUTHENTICATION is deliberately absent: Meta's authentication templates are a
 * fixed one-time-code format this platform does not send (the authoring
 * validator refuses them too).
 */
export type LibraryCategory = 'UTILITY' | 'MARKETING';

export type LibraryLanguage = 'ar' | 'en';

/**
 * The library's own organisation — what a clinic browses by. Independent of
 * the Meta category: "appointment reminders" are UTILITY, "offers" MARKETING,
 * and some groups hold both (see each entry's `proposedCategory`).
 */
export const LIBRARY_GROUPS = [
  'saudi_occasions',
  'offers',
  'appointment_reminders',
  'booking_confirmation',
  'reschedule_cancel',
  'post_visit',
  'case_followup',
  'lab_tests',
  'medication_instructions',
  'welcome',
  'reengagement',
  'feedback',
  'birthdays',
  'seasonal_campaigns',
  'announcements',
  'packages',
  'health_awareness',
] as const;

export type LibraryGroup = (typeof LIBRARY_GROUPS)[number];

/**
 * When an occasion falls. Hijri occasions move ~11 days earlier every
 * Gregorian year, so they carry the Hijri month/day ONLY — never a Gregorian
 * date that would be wrong next year. Scheduling them is the clinic's call.
 */
export type LibraryOccasion =
  | { calendar: 'gregorian'; month: number; day: number }
  | { calendar: 'hijri'; hijriMonth: number; hijriDay?: number }
  | { calendar: 'seasonal'; months: number[] };

export type LibraryCategoryRationale =
  /** Confirms, reminds or updates something the patient booked or received. */
  | 'transactional'
  /** Asks about one specific, completed visit — no promotion. */
  | 'transaction_feedback'
  | 'invites_rebooking'
  | 'promotional'
  | 'winback'
  /** A greeting for an occasion — Meta treats greetings as marketing. */
  | 'greeting'
  /** General health education not tied to a visit. */
  | 'awareness'
  /** A clinic-wide notice not tied to the patient's own booking. */
  | 'announcement';

export interface LibraryButtonDef {
  type: 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER';
  text: string;
  /** URL button: may contain `__APP_URL__`. Omitted = the clinic must supply it. */
  url?: string;
  /** URL button ending in `{{1}}`: a complete sample link for Meta. */
  urlExample?: string;
  /** Which install-time value fills this button. */
  fill?: 'clinic_phone' | 'offer_url';
}

export interface LibraryTemplateDef {
  /** Stable identifier — never changes once shipped. */
  key: string;
  /** The language-independent family key (the Arabic and English copies share it). */
  family: string;
  /** Bumped whenever the copy / structure changes. */
  version: number;
  /** Meta template name (lower-case, digits, underscores). */
  name: string;
  language: LibraryLanguage;
  group: LibraryGroup;
  proposedCategory: LibraryCategory;
  /** Internal display name, both UI languages. */
  title: Record<LibraryLanguage, string>;
  /** One line on what it is for, both UI languages. */
  description: Record<LibraryLanguage, string>;
  /** Legacy i18n key for the six original entries (frontend dictionary). */
  purposeKey: string;
  /** Static TEXT header (no placeholder — this platform fills BODY parameters only). */
  header?: string;
  body: string;
  /** One fictional sample per body placeholder, in order. */
  bodyExamples: string[];
  footer?: string;
  buttons: LibraryButtonDef[];
  /** Default placeholder → trusted data source. A missing key means "the clinic must choose". */
  defaultMapping: Record<string, string>;
  /** Why this proposed category — shown to the owner. */
  categoryRationale: LibraryCategoryRationale;
  occasion?: LibraryOccasion;
}
