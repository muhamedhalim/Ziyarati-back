import { validateTemplateAuthoring } from '../template-authoring.validator';
import { metaToAuthoringComponents } from '../template-components.util';
import { unboundPlaceholders } from '../template-readiness';
import {
  orderedBodyParameters,
  unsupportedTemplateShape,
  urlButtonParameters,
} from '../template-variables.util';
import {
  WHATSAPP_LIBRARY_KEY_MAX,
  WHATSAPP_TEMPLATE_NAME_PATTERN,
  WHATSAPP_TEMPLATE_VARIABLE_SOURCES,
} from '../whatsapp.constants';
import {
  LIBRARY_GROUPS,
  buildLibraryComponents,
  LibraryInstallValues,
  TEMPLATE_LIBRARY,
} from './template-library.catalog';

const FULL: LibraryInstallValues = {
  appUrl: 'https://app.ziyaratech.test',
  clinicPhone: '+966501234567',
  offerUrl: 'https://clinic.example.com/offers',
};

const env = (key: string) => {
  const def = TEMPLATE_LIBRARY.find((d) => d.key === key)!;
  const components = buildLibraryComponents(def, FULL);
  return {
    def,
    components,
    stored: { components, parameter_format: 'POSITIONAL' },
  };
};

describe('template library catalog', () => {
  it('keeps the six original entries under their shipped keys, names and version', () => {
    const original = [
      ['appointment_confirmation', 'appointment_confirmation_ar', 'UTILITY'],
      ['appointment_reminder_24h', 'appointment_reminder_24h', 'UTILITY'],
      ['post_visit_followup', 'post_visit_followup_ar', 'MARKETING'],
      [
        'followup_booking_invitation',
        'followup_booking_invitation_ar',
        'MARKETING',
      ],
      ['clinic_special_offer', 'clinic_special_offer_ar', 'MARKETING'],
      ['patient_reengagement', 'patient_reengagement_ar', 'MARKETING'],
    ];
    for (const [key, name, category] of original) {
      const def = TEMPLATE_LIBRARY.find((t) => t.key === key)!;
      expect(def).toBeDefined();
      expect(def.name).toBe(name);
      expect(def.language).toBe('ar');
      expect(def.version).toBe(1);
      expect(def.proposedCategory).toBe(category);
      // No header was added: that would change an already-adopted copy's shape.
      expect(def.header).toBeUndefined();
    }
  });

  it('has unique keys, unique (name, language) pairs and Meta-legal names', () => {
    expect(new Set(TEMPLATE_LIBRARY.map((t) => t.key)).size).toBe(
      TEMPLATE_LIBRARY.length,
    );
    expect(
      new Set(TEMPLATE_LIBRARY.map((t) => `${t.name}|${t.language}`)).size,
    ).toBe(TEMPLATE_LIBRARY.length);
    for (const t of TEMPLATE_LIBRARY) {
      expect(t.name).toMatch(WHATSAPP_TEMPLATE_NAME_PATTERN);
      expect(t.key.length).toBeLessThanOrEqual(WHATSAPP_LIBRARY_KEY_MAX);
      expect(['ar', 'en']).toContain(t.language);
      expect(t.version).toBeGreaterThanOrEqual(1);
      expect(
        t.title.ar && t.title.en && t.description.ar && t.description.en,
      ).toBeTruthy();
    }
  });

  it('covers every library group, each with at least one entry', () => {
    for (const group of LIBRARY_GROUPS) {
      expect(TEMPLATE_LIBRARY.some((t) => t.group === group)).toBe(true);
    }
    for (const t of TEMPLATE_LIBRARY) expect(LIBRARY_GROUPS).toContain(t.group);
  });

  it('every family ships an Arabic and an English copy with the same placeholders and bindings', () => {
    const families = new Map<string, (typeof TEMPLATE_LIBRARY)[number][]>();
    for (const t of TEMPLATE_LIBRARY)
      families.set(t.family, [...(families.get(t.family) ?? []), t]);
    for (const [, defs] of families) {
      expect(defs.map((d) => d.language).sort()).toEqual(['ar', 'en']);
      const [x, y] = defs;
      expect(x.defaultMapping).toEqual(y.defaultMapping);
      expect(orderedBodyParameters(env(x.key).stored)).toEqual(
        orderedBodyParameters(env(y.key).stored),
      );
      expect(x.proposedCategory).toBe(y.proposedCategory);
      expect(x.buttons.map((b) => b.type)).toEqual(
        y.buttons.map((b) => b.type),
      );
    }
  });

  it('covers the Saudi occasions, and gives Hijri ones no fixed Gregorian date', () => {
    const families = new Set(TEMPLATE_LIBRARY.map((t) => t.family));
    for (const f of [
      'founding_day_greeting',
      'flag_day_greeting',
      'national_day_greeting',
      'ramadan_greeting',
      'ramadan_last_ten',
      'eid_al_fitr_greeting',
      'eid_al_adha_greeting',
      'hajj_season_health',
      'umrah_season_health',
      'back_to_school_checkup',
      'summer_health_campaign',
      'white_friday_offer',
      'new_year_greeting',
    ]) {
      expect(families).toContain(f);
    }
    const at = (f: string) =>
      TEMPLATE_LIBRARY.find((t) => t.family === f)!.occasion;
    expect(at('founding_day_greeting')).toEqual({
      calendar: 'gregorian',
      month: 2,
      day: 22,
    });
    expect(at('flag_day_greeting')).toEqual({
      calendar: 'gregorian',
      month: 3,
      day: 11,
    });
    expect(at('national_day_greeting')).toEqual({
      calendar: 'gregorian',
      month: 9,
      day: 23,
    });
    for (const f of [
      'ramadan_greeting',
      'ramadan_last_ten',
      'eid_al_fitr_greeting',
      'eid_al_adha_greeting',
      'hajj_season_health',
    ]) {
      const o = at(f)!;
      expect(o.calendar).toBe('hijri');
      expect(o).not.toHaveProperty('month');
      expect(o).not.toHaveProperty('day');
    }
  });

  it('proposes MARKETING for every greeting, offer, campaign, win-back and awareness message', () => {
    const marketingGroups = [
      'saudi_occasions',
      'offers',
      'seasonal_campaigns',
      'birthdays',
      'health_awareness',
      'reengagement',
    ];
    const marketingReasons = [
      'greeting',
      'promotional',
      'winback',
      'awareness',
      'announcement',
      'invites_rebooking',
    ];
    for (const t of TEMPLATE_LIBRARY) {
      if (
        marketingGroups.includes(t.group) ||
        marketingReasons.includes(t.categoryRationale)
      ) {
        expect(`${t.key}:${t.proposedCategory}`).toBe(`${t.key}:MARKETING`);
      }
    }
  });

  it('proposes UTILITY only for messages about the patient’s own booking or visit', () => {
    for (const t of TEMPLATE_LIBRARY.filter(
      (d) => d.proposedCategory === 'UTILITY',
    )) {
      expect(['transactional', 'transaction_feedback']).toContain(
        t.categoryRationale,
      );
    }
  });

  it('text headers are static and within Meta’s 60-character limit', () => {
    for (const t of TEMPLATE_LIBRARY.filter((d) => d.header)) {
      expect(t.header!.length).toBeLessThanOrEqual(60);
      expect(t.header).not.toMatch(/[{}*_~\n]/);
      const header = env(t.key).components[0];
      expect(header).toEqual({
        type: 'HEADER',
        format: 'TEXT',
        text: t.header,
      });
    }
  });

  it.each(TEMPLATE_LIBRARY.map((t) => [t.key]))(
    '%s has enough fixed text for its variables (no density warning)',
    (key) => {
      const { stored, def } = env(key);
      const result = validateTemplateAuthoring({
        category: def.proposedCategory,
        components: metaToAuthoringComponents(stored),
      });
      expect(
        result.issues.filter((i) => i.code === 'VARIABLE_DENSITY'),
      ).toEqual([]);
    },
  );

  it.each(TEMPLATE_LIBRARY.map((t) => [t.key]))(
    '%s passes the pre-submission validator once install values are filled in',
    (key) => {
      const { stored } = env(key);
      const result = validateTemplateAuthoring({
        category: TEMPLATE_LIBRARY.find((t) => t.key === key)!.proposedCategory,
        components: metaToAuthoringComponents(stored),
      });
      expect(result.issues.filter((i) => i.severity === 'error')).toEqual([]);
      expect(result.valid).toBe(true);
    },
  );

  it.each(TEMPLATE_LIBRARY.map((t) => [t.key]))(
    '%s is something this platform can send (shape check)',
    (key) => {
      expect(unsupportedTemplateShape(env(key).stored)).toBeUndefined();
    },
  );

  it.each(TEMPLATE_LIBRARY.map((t) => [t.key]))(
    '%s only binds placeholders it declares, to sources that exist',
    (key) => {
      const { def, stored } = env(key);
      const declared = [
        ...orderedBodyParameters(stored),
        ...urlButtonParameters(stored).map((p) => p.key),
      ];
      for (const [placeholder, source] of Object.entries(def.defaultMapping)) {
        expect(declared).toContain(placeholder);
        expect(WHATSAPP_TEMPLATE_VARIABLE_SOURCES).toContain(source);
      }
      expect(def.bodyExamples).toHaveLength(
        orderedBodyParameters(stored).length,
      );
    },
  );

  it('leaves the offer text and end date of the promotion for the clinic to write', () => {
    const { def, stored } = env('clinic_special_offer');
    expect(
      unboundPlaceholders({
        components: stored,
        variable_mapping: def.defaultMapping,
      }),
    ).toEqual(['3', '4']);
  });

  it('every other template is fully bound out of the box', () => {
    // Values only the clinic (or the sender, per message) can know: offer
    // terms, holiday hours, a new doctor, a package balance/expiry.
    const CLINIC_WRITES = new Set([
      'clinic_special_offer',
      'discount_offer',
      'white_friday_offer',
      'birthday_gift_offer',
      'package_renewal_offer',
      'holiday_working_hours',
      'new_doctor_announcement',
      'package_sessions_remaining',
      'package_expiry_reminder',
    ]);
    for (const def of TEMPLATE_LIBRARY.filter(
      (d) => !CLINIC_WRITES.has(d.family),
    )) {
      const { stored } = env(def.key);
      expect(
        unboundPlaceholders({
          components: stored,
          variable_mapping: def.defaultMapping,
        }),
      ).toEqual([]);
    }
  });

  it('the confirmation template carries a dynamic link button bound to the reschedule token, with a sample link', () => {
    const { stored, components } = env('appointment_confirmation');
    expect(urlButtonParameters(stored)).toEqual([
      { index: 0, key: 'button_0' },
    ]);
    const button = (components.find((c) => c.type === 'BUTTONS')!.buttons ??
      [])[0];
    expect(button.url).toBe(
      'https://app.ziyaratech.test/appointment-action/{{1}}',
    );
    expect(button.example?.[0]).toMatch(
      /^https:\/\/app\.ziyaratech\.test\/appointment-action\/\S+$/,
    );
  });

  it('keeps promotional wording out of the UTILITY templates', () => {
    const promo = /عرض|خصم|تخفيض|مجان|هدية|اشترك|offer|discount|sale|free/i;
    for (const def of TEMPLATE_LIBRARY.filter(
      (d) => d.proposedCategory === 'UTILITY',
    )) {
      expect(def.body).not.toMatch(promo);
      expect(def.footer ?? '').not.toMatch(promo);
      for (const b of def.buttons) expect(b.text).not.toMatch(promo);
    }
  });

  it('carries no real-looking personal data in the samples sent to Meta', () => {
    for (const def of TEMPLATE_LIBRARY) {
      for (const sample of def.bodyExamples) {
        expect(sample).not.toMatch(/\d{7,}/); // no phone / ID numbers
        expect(sample).not.toMatch(/@/);
      }
    }
  });

  it('every marketing template tells the patient how to stop (footer + stop button)', () => {
    for (const def of TEMPLATE_LIBRARY.filter(
      (d) => d.proposedCategory === 'MARKETING',
    )) {
      const stop = def.language === 'ar' ? 'إيقاف' : 'Stop';
      expect(def.footer).toContain(stop);
      // First button, so it is never hidden behind "see all options".
      expect(def.buttons[0]).toEqual({ type: 'QUICK_REPLY', text: stop });
    }
  });

  describe('install values that are not known yet', () => {
    it('leaves the phone out rather than inventing one — and the validator then blocks submission', () => {
      const def = TEMPLATE_LIBRARY.find(
        (d) => d.key === 'appointment_reminder_24h',
      )!;
      const components = buildLibraryComponents(def, {
        appUrl: 'https://app.test',
      });
      const phone = components.find((c) => c.type === 'BUTTONS')!.buttons![0];
      expect(phone.phone_number).toBeUndefined();

      const result = validateTemplateAuthoring({
        category: 'UTILITY',
        components: metaToAuthoringComponents({ components }),
      });
      expect(result.valid).toBe(false);
      expect(result.issues.map((i) => i.code)).toContain(
        'BUTTON_PHONE_REQUIRED',
      );
    });

    it('leaves the offer link out until the clinic supplies it', () => {
      const def = TEMPLATE_LIBRARY.find(
        (d) => d.key === 'clinic_special_offer',
      )!;
      const components = buildLibraryComponents(def, {
        appUrl: 'https://app.test',
        clinicPhone: '+966501234567',
      });
      const result = validateTemplateAuthoring({
        category: 'MARKETING',
        components: metaToAuthoringComponents({ components }),
      });
      expect(result.valid).toBe(false);
      expect(result.issues.map((i) => i.code)).toContain('BUTTON_URL_REQUIRED');
    });

    it('an http (non-https) app URL is refused by the validator, not silently submitted', () => {
      const def = TEMPLATE_LIBRARY.find(
        (d) => d.key === 'appointment_confirmation',
      )!;
      const components = buildLibraryComponents(def, {
        appUrl: 'http://localhost:3000',
        clinicPhone: '+966501234567',
      });
      const result = validateTemplateAuthoring({
        category: 'UTILITY',
        components: metaToAuthoringComponents({ components }),
      });
      expect(result.valid).toBe(false);
      expect(result.issues.map((i) => i.code)).toContain('BUTTON_URL_INVALID');
    });
  });
});
