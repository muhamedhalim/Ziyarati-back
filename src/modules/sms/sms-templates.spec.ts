import {
  placeholdersOf,
  renderSmsTemplate,
  SMS_TEMPLATES,
  SmsTemplateError,
  type SmsTemplateDef,
  type SmsTemplateKey,
} from './sms-templates';

/**
 * CST (Saudi Arabia) template rules — contracts/sms-provider.md §Templates. A template that breaks
 * one is not registrable, and an unregistered SMS is filtered (undelivered) from early 2027.
 */
const ENTRIES = Object.entries(SMS_TEMPLATES) as Array<
  [SmsTemplateKey, SmsTemplateDef]
>;

describe('SMS templates follow the CST registration rules', () => {
  it.each(ENTRIES)('%s has both Arabic and English text', (_key, def) => {
    expect(def.body.ar.trim()).not.toBe('');
    expect(def.body.en.trim()).not.toBe('');
    expect(/[؀-ۿ]/.test(def.body.ar)).toBe(true);
  });

  for (const [key, def] of ENTRIES) {
    for (const locale of ['ar', 'en'] as const) {
      const body = def.body[locale];
      describe(`${key} (${locale})`, () => {
        const names = placeholdersOf(body);

        it('declares exactly the placeholders it uses, at most two', () => {
          expect([...new Set(names)].sort()).toEqual([...def.variables].sort());
          expect(def.variables.length).toBeLessThanOrEqual(2);
          expect(def.maxVariableLength).toBeLessThanOrEqual(30);
        });

        it('has no variable at the start or the end', () => {
          expect(body.trimStart().startsWith('{')).toBe(false);
          // A sentence may end with punctuation, but the last word may not be a variable.
          expect(/\{[^}]+\}[\s.!،。]*$/u.test(body)).toBe(false);
        });

        it('has no two variables side by side', () => {
          expect(/\}\s*\{/.test(body)).toBe(false);
        });

        it('keeps variables at most 40% of the text at their maximum length', () => {
          const fixed = body.replace(/\{[^}]+\}/g, '').length;
          const variable = names.length * def.maxVariableLength;
          expect(variable / (fixed + variable)).toBeLessThanOrEqual(0.4);
        });

        it('carries no link shortener and no plain-http link', () => {
          expect(
            /https?:\/\/(bit\.ly|tinyurl\.com|t\.co|goo\.gl|ow\.ly)\b/i.test(
              body,
            ),
          ).toBe(false);
          expect(/http:\/\//i.test(body)).toBe(false);
        });
      });
    }
  }
});

describe('renderSmsTemplate', () => {
  it('renders the OTP template with the code in the middle', () => {
    const en = renderSmsTemplate('PATIENT_OTP', 'en', { code: '482913' });
    expect(en).toBe(
      'Your verification code is 482913, valid for 5 minutes. Do not share it.',
    );
    const ar = renderSmsTemplate('PATIENT_OTP', 'ar', { code: '482913' });
    expect(ar).toContain('482913');
    expect(ar).not.toContain('{code}');
  });

  it('refuses missing, extra or malformed variables without echoing the value', () => {
    expect(() => renderSmsTemplate('PATIENT_OTP', 'en', {})).toThrow(
      SmsTemplateError,
    );
    expect(() =>
      renderSmsTemplate('PATIENT_OTP', 'en', { code: '123456', extra: 'x' }),
    ).toThrow(SmsTemplateError);
    try {
      renderSmsTemplate('PATIENT_OTP', 'en', { code: 'visit evil.example' });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(SmsTemplateError);
      expect((err as Error).message).not.toContain('evil');
    }
    expect(() =>
      renderSmsTemplate('PATIENT_OTP', 'en', { code: '1234567' }),
    ).toThrow(SmsTemplateError);
  });
});
