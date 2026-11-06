import {
  formatCalendarDate,
  formatDaysLeftCaption,
  formatDaysPhrase,
} from './countdown-copy.util';

describe('countdown-copy.util', () => {
  describe('formatDaysPhrase', () => {
    it.each<[string, number | string, string]>([
      ['en', 1, '1 day'],
      ['en', 0, '0 days'],
      ['en', 2, '2 days'],
      ['en', '14', '14 days'],
      ['ar', 1, 'يوم واحد'],
      ['ar', 2, 'يومان'],
      ['ar', 3, '3 أيام'],
      ['ar', '10', '10 أيام'],
      ['ar', 11, '11 يومًا'],
      ['ar', 30, '30 يومًا'],
      ['ar', 0, '0 يومًا'],
    ])('%s %p → %s', (locale, n, expected) => {
      expect(formatDaysPhrase(locale, n)).toBe(expected);
    });

    it('treats an unknown locale as English and a bad number as 0', () => {
      expect(formatDaysPhrase('fr', 3)).toBe('3 days');
      expect(formatDaysPhrase('en', Number.NaN)).toBe('0 days');
      expect(formatDaysPhrase('en', -4)).toBe('0 days');
    });

    it('passes a value it cannot interpret through unchanged (the missing-value placeholder)', () => {
      expect(formatDaysPhrase('en', '—')).toBe('—');
      expect(formatDaysPhrase('ar', '«daysRemaining-0»')).toBe(
        '«daysRemaining-0»',
      );
    });
  });

  describe('formatDaysLeftCaption', () => {
    it.each<[string, number, string]>([
      ['en', 1, 'day left'],
      ['en', 5, 'days left'],
      ['ar', 1, 'يوم متبقٍ'],
      ['ar', 2, 'يومان متبقيان'],
      ['ar', 7, 'أيام متبقية'],
      ['ar', 12, 'يومًا متبقيًا'],
    ])('%s %i → %s', (locale, n, expected) => {
      expect(formatDaysLeftCaption(locale, n)).toBe(expected);
    });
  });

  describe('formatCalendarDate', () => {
    it('formats a YYYY-MM-DD date as a plain calendar day in English', () => {
      expect(formatCalendarDate('en', '2026-04-03')).toBe('3 April 2026');
      expect(formatCalendarDate('en', '2026-12-31')).toBe('31 December 2026');
    });

    it('formats it in Arabic with Western digits and the Gregorian calendar', () => {
      const out = formatCalendarDate('ar', '2026-04-03');
      expect(out).toMatch(/[؀-ۿ]/); // Arabic month name
      expect(out).toContain('2026'); // not 1447 (Hijri) and not Arabic-Indic digits
      expect(out).toMatch(/\b3\b/);
    });

    it('does not shift across a day boundary (no time zone is applied)', () => {
      expect(formatCalendarDate('en', '2026-01-01')).toBe('1 January 2026');
      expect(formatCalendarDate('en', '2026-03-29')).toBe('29 March 2026');
    });

    it('passes through anything that is not a real calendar date', () => {
      expect(formatCalendarDate('en', '—')).toBe('—');
      expect(formatCalendarDate('en', '«endsOn-1»')).toBe('«endsOn-1»');
      expect(formatCalendarDate('en', '2026-02-31')).toBe('2026-02-31');
      expect(formatCalendarDate('en', '2026-04-03T10:00:00Z')).toBe(
        '2026-04-03T10:00:00Z',
      );
    });
  });
});
