<<<<<<< HEAD
import { isOptOutMessage, parseOptOutKeywords } from './opt-out.util';
=======
import {
  isOptOutMessage,
  OPT_OUT_KEYWORD_LIMITS,
  parseOptOutKeywords,
  resolveOptOutKeywords,
  validateOptOutKeywords,
} from './opt-out.util';
import { SETTINGS_REGISTRY, SettingKey } from '../platform/settings.registry';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

const KEYWORDS = 'stop,unsubscribe,cancel,opt out,optout,إلغاء,إيقاف,توقف,الغاء الاشتراك';

describe('isOptOutMessage (FND-024)', () => {
  it('matches the exact keyword regardless of case', () => {
    expect(isOptOutMessage('stop', KEYWORDS)).toBe(true);
    expect(isOptOutMessage('STOP', KEYWORDS)).toBe(true);
    expect(isOptOutMessage('Stop', KEYWORDS)).toBe(true);
  });

  it('matches with surrounding/extra whitespace', () => {
    expect(isOptOutMessage('  stop  ', KEYWORDS)).toBe(true);
    expect(isOptOutMessage('stop\n', KEYWORDS)).toBe(true);
  });

  it('matches with trailing punctuation', () => {
    expect(isOptOutMessage('stop!', KEYWORDS)).toBe(true);
    expect(isOptOutMessage('stop.', KEYWORDS)).toBe(true);
  });

  it('matches Arabic opt-out terms', () => {
    expect(isOptOutMessage('إلغاء', KEYWORDS)).toBe(true);
    expect(isOptOutMessage('توقف', KEYWORDS)).toBe(true);
    expect(isOptOutMessage('  إيقاف  ', KEYWORDS)).toBe(true);
  });

  it('matches a multi-word keyword exactly', () => {
    expect(isOptOutMessage('opt out', KEYWORDS)).toBe(true);
    expect(isOptOutMessage('Opt   Out', KEYWORDS)).toBe(true); // collapsed internal whitespace
  });

  it('does NOT match a sentence that merely contains a keyword-shaped word (exact match only, not substring)', () => {
    expect(isOptOutMessage('please stop calling me at odd hours, thanks', KEYWORDS)).toBe(false);
    expect(isOptOutMessage('I want to cancel my appointment tomorrow', KEYWORDS)).toBe(false);
  });

  it('does NOT match unrelated content', () => {
    expect(isOptOutMessage('Hi, what time do you open?', KEYWORDS)).toBe(false);
    expect(isOptOutMessage('', KEYWORDS)).toBe(false);
  });

  it('reflects keyword-set changes without any code change (data, not hardcoded)', () => {
    expect(isOptOutMessage('quit', KEYWORDS)).toBe(false);
    expect(isOptOutMessage('quit', `${KEYWORDS},quit`)).toBe(true);
  });
});

describe('parseOptOutKeywords', () => {
  it('normalizes, trims, and de-duplicates', () => {
    expect(parseOptOutKeywords('Stop, STOP , stop')).toEqual(['stop']);
  });

  it('drops empty entries from trailing/double commas', () => {
    expect(parseOptOutKeywords('stop,,cancel,')).toEqual(['stop', 'cancel']);
  });
});
<<<<<<< HEAD
=======

describe('parseOptOutKeywords — separators', () => {
  it('splits on the Arabic comma and on line breaks as well as the Latin comma', () => {
    expect(parseOptOutKeywords('stop،إيقاف,توقف\nquit\r\nend')).toEqual([
      'stop',
      'إيقاف',
      'توقف',
      'quit',
      'end',
    ]);
  });

  it('a keyword typed after an Arabic comma now matches', () => {
    expect(isOptOutMessage('إيقاف', 'stop،إيقاف')).toBe(true);
  });
});

describe('validateOptOutKeywords', () => {
  it('accepts the registry default (the default must pass its own validator)', () => {
    const def = SETTINGS_REGISTRY[SettingKey.WHATSAPP_OPT_OUT_KEYWORDS]
      .default as string;
    expect(validateOptOutKeywords(def)).toBeNull();
  });

  it('accepts a sensible custom list in either script', () => {
    expect(validateOptOutKeywords('stop, quit, أوقف، ايقاف')).toBeNull();
  });

  it('rejects an empty or separator-only value (it would disable opt-out everywhere)', () => {
    expect(validateOptOutKeywords('')).toMatch(/at least one keyword/);
    expect(validateOptOutKeywords('   ')).toMatch(/at least one keyword/);
    expect(validateOptOutKeywords(',، ,\n')).toMatch(/at least one keyword/);
  });

  it.each([
    'cancel',
    'Cancel',
    'إلغاء',
    'yes',
    'OK!',
    'نعم',
    'thank you',
    'السلام عليكم',
  ])('rejects the everyday word %p and names it', (word) => {
    expect(validateOptOutKeywords(`stop,${word}`)).toMatch(/everyday word/);
  });

  it('does not reject a longer phrase that merely contains an everyday word', () => {
    expect(validateOptOutKeywords('stop,cancel subscription')).toBeNull();
  });

  it('enforces the count, per-keyword and total length limits', () => {
    const many = Array.from(
      { length: OPT_OUT_KEYWORD_LIMITS.MAX_KEYWORDS + 1 },
      (_, i) => `kw${i}`,
    ).join(',');
    expect(validateOptOutKeywords(many)).toMatch(/at most 50 keywords/);
    expect(validateOptOutKeywords('x'.repeat(41))).toMatch(/longer than 40/);
    expect(validateOptOutKeywords('a,'.repeat(600))).toMatch(
      /at most 1000 characters/,
    );
  });
});

describe('resolveOptOutKeywords (runtime guard)', () => {
  const FALLBACK = 'stop,توقف';

  it('uses a usable stored value as is', () => {
    expect(resolveOptOutKeywords('quit', FALLBACK)).toEqual({
      csv: 'quit',
      usedFallback: false,
    });
  });

  it.each(['', '   ', ',،', null, undefined, 42, { a: 1 }])(
    'falls back to the default for the unusable stored value %p',
    (stored) => {
      expect(resolveOptOutKeywords(stored, FALLBACK)).toEqual({
        csv: FALLBACK,
        usedFallback: true,
      });
    },
  );
});

describe('registry default', () => {
  it('no longer treats "cancel" / "إلغاء" (appointment cancellation) as opt-out', () => {
    const def = SETTINGS_REGISTRY[SettingKey.WHATSAPP_OPT_OUT_KEYWORDS]
      .default as string;
    expect(isOptOutMessage('Cancel', def)).toBe(false);
    expect(isOptOutMessage('إلغاء', def)).toBe(false);
    expect(isOptOutMessage('STOP', def)).toBe(true);
    expect(isOptOutMessage('توقف', def)).toBe(true);
  });
});
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
