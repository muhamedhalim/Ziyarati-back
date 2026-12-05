/**
 * Spec 022 — SMS templates (contracts/sms-provider.md §Templates).
 *
 * Saudi Arabia (CST) requires every local SMS to match a template registered in advance. The text
 * below MUST equal the registered text character for character, so it lives in code (reviewed,
 * versioned) and `sms-templates.spec.ts` enforces the CST shape rules: at most 2 variables, no
 * variable at the start or end, no two variables side by side, variables at most 40% of the text,
 * no link shorteners, Arabic and English both present.
 *
 * `cstRef` records the registration ids once the templates are approved (task T003, operator).
 * Placeholders use `{name}`; the provider never receives the template, only the rendered body.
 */
export type SmsLocale = 'ar' | 'en';

export interface SmsTemplateDef {
  /** Variable names, in the order they appear. */
  variables: readonly string[];
  /** Maximum rendered length of each variable (CST: at most 30 characters). */
  maxVariableLength: number;
  /** Allowed shape of each variable value. */
  variablePattern: RegExp;
  cstRef: Record<SmsLocale, string | null>;
  body: Record<SmsLocale, string>;
}

export const SMS_TEMPLATES = {
  PATIENT_OTP: {
    variables: ['code'],
    maxVariableLength: 6,
    variablePattern: /^\d{6}$/,
    cstRef: { ar: null, en: null },
    body: {
      ar: 'رمز التحقق الخاص بك هو {code} وصالح لمدة 5 دقائق، لا تشاركه مع أحد.',
      en: 'Your verification code is {code}, valid for 5 minutes. Do not share it.',
    },
  },
} as const satisfies Record<string, SmsTemplateDef>;

export type SmsTemplateKey = keyof typeof SMS_TEMPLATES;

const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g;

/** Placeholder names in the order they occur in `body`. */
export function placeholdersOf(body: string): string[] {
  return [...body.matchAll(PLACEHOLDER)].map((m) => m[1]);
}

export class SmsTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmsTemplateError';
  }
}

/**
 * Renders a template. Every declared variable must be supplied, match the template's pattern and
 * fit its length; nothing else may be supplied. The values never appear in the error message.
 */
export function renderSmsTemplate(
  key: SmsTemplateKey,
  locale: SmsLocale,
  variables: Record<string, string>,
): string {
  const def: SmsTemplateDef = SMS_TEMPLATES[key];
  const body = def.body[locale];
  if (!body)
    throw new SmsTemplateError(`Template ${key} has no ${locale} text`);
  const supplied = Object.keys(variables).sort();
  const expected = [...def.variables].sort();
  if (supplied.join(',') !== expected.join(',')) {
    throw new SmsTemplateError(
      `Template ${key} expects variables [${expected.join(', ')}], got [${supplied.join(', ')}]`,
    );
  }
  for (const name of def.variables) {
    const v = variables[name];
    if (
      typeof v !== 'string' ||
      v.length === 0 ||
      v.length > def.maxVariableLength ||
      !def.variablePattern.test(v)
    ) {
      throw new SmsTemplateError(`Template ${key} variable ${name} is invalid`);
    }
  }
  return body.replace(PLACEHOLDER, (_m, name: string) => variables[name]);
}
