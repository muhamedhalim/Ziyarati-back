import type { MetaTemplateComponentInput } from '../meta/meta-graph.client';

/**
 * The ready-made WhatsApp templates every clinic can adopt.
 *
 * This is a VERSIONED CATALOG IN CODE, not rows in a table: it is identical for
 * every tenant, reviewed in git, and carries nothing a clinic owns. A clinic's
 * copy is a separate `whatsapp_templates` row created by an explicit "adopt"
 * (see `WhatsappTemplateLibraryService`) — so there is no per-tenant seeding to
 * duplicate, nothing is ever sent to Meta on adoption, and raising `version`
 * here OFFERS an update without touching what a clinic already edited.
 *
 * Rules that apply to every entry:
 *  - Arabic (`ar`) or English (`en`), positional `{{1}}…{{n}}` placeholders;
 *    a static TEXT header at most (no header placeholder — only BODY is filled).
 *  - The category is a PROPOSAL. Meta decides the final one; everything
 *    downstream (consent gating, UI) follows the category Meta reports back.
 *  - No promotional wording in a UTILITY template.
 *  - Examples submitted to Meta are fictional — never a real patient or clinic.
 *  - Nothing clinical is bound to a placeholder (see `WHATSAPP_TEMPLATE_VARIABLE_SOURCE`).
 *
 * Install-time values are filled when a clinic adopts an entry: `__APP_URL__`
 * (the app's public base URL), the clinic's phone for call buttons, and the
 * clinic's own offer link where an entry needs one.
 */
import {
  APP_URL_TOKEN,
  LIBRARY_GROUPS,
  LibraryTemplateDef,
} from './template-library.types';
import { expandFamily } from './template-library.family';
import { CARE_FAMILIES } from './entries/care.entries';
import { MARKETING_FAMILIES } from './entries/marketing.entries';

export { APP_URL_TOKEN, LIBRARY_GROUPS } from './template-library.types';
export type {
  LibraryButtonDef,
  LibraryCategory,
  LibraryCategoryRationale,
  LibraryGroup,
  LibraryLanguage,
  LibraryOccasion,
  LibraryTemplateDef,
} from './template-library.types';

/**
 * Every entry, ordered by library group (the order clinics browse in), then
 * as authored. Each family contributes an Arabic and an English entry.
 */
export const TEMPLATE_LIBRARY: readonly LibraryTemplateDef[] = [
  ...CARE_FAMILIES,
  ...MARKETING_FAMILIES,
]
  .flatMap(expandFamily)
  .sort(
    (a, b) => LIBRARY_GROUPS.indexOf(a.group) - LIBRARY_GROUPS.indexOf(b.group),
  );

export function findLibraryTemplate(
  key: string,
): LibraryTemplateDef | undefined {
  return TEMPLATE_LIBRARY.find((t) => t.key === key);
}

export interface LibraryInstallValues {
  /** The app's public base URL (no trailing slash). */
  appUrl: string;
  /** Normalised E.164 clinic phone, or `undefined` if the clinic has none yet. */
  clinicPhone?: string;
  /** The clinic's own offer link (promotional template). */
  offerUrl?: string;
}

/**
 * Catalog entry → the Meta-shaped components stored on the draft.
 *
 * Deliberately lenient about install-time values that are not known yet (a
 * clinic with no phone on file, an offer link not typed): the field is simply
 * left out, the draft is saved, and the pre-submission validator then refuses
 * to SUBMIT it until the clinic fills it in — a blank is never sent to Meta.
 */
export function buildLibraryComponents(
  def: LibraryTemplateDef,
  values: LibraryInstallValues,
): MetaTemplateComponentInput[] {
  const withBase = (s: string | undefined) =>
    s?.split(APP_URL_TOKEN).join(values.appUrl);

  const components: MetaTemplateComponentInput[] = [
    ...(def.header
      ? [{ type: 'HEADER' as const, format: 'TEXT' as const, text: def.header }]
      : []),
    {
      type: 'BODY',
      text: def.body,
      example: { body_text: [def.bodyExamples] },
    },
  ];
  if (def.footer) components.push({ type: 'FOOTER', text: def.footer });

  if (def.buttons.length > 0) {
    components.push({
      type: 'BUTTONS',
      buttons: def.buttons.map((b) => {
        if (b.type === 'PHONE_NUMBER') {
          return {
            type: 'PHONE_NUMBER' as const,
            text: b.text,
            ...(values.clinicPhone ? { phone_number: values.clinicPhone } : {}),
          };
        }
        if (b.type === 'URL') {
          const url =
            b.fill === 'offer_url' ? values.offerUrl : withBase(b.url);
          return {
            type: 'URL' as const,
            text: b.text,
            ...(url ? { url } : {}),
            ...(b.urlExample
              ? { example: [withBase(b.urlExample) as string] }
              : {}),
          };
        }
        return { type: 'QUICK_REPLY' as const, text: b.text };
      }),
    });
  }
  return components;
}
