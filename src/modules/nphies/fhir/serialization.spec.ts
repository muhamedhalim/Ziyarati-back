import {
  MAX_LENGTHS,
  SerializationError,
  TIME_TOLERANCE_MS,
  assertMaxLength,
  codeableConcept,
  completeDate,
  dateTimeWithZone,
  identifier,
  money,
  stripEmpty,
  toBytes,
  toInstant,
  withinTolerance,
} from './serialization';

describe('FHIR serialization rules (V2.7 §3)', () => {
  describe('identifier', () => {
    it('keeps system and value', () => {
      expect(identifier('http://example.test/id', 'X1')).toEqual({
        system: 'http://example.test/id',
        value: 'X1',
      });
    });
    it('refuses a missing system or value', () => {
      expect(() => identifier('', 'X1')).toThrow(SerializationError);
      expect(() => identifier('http://example.test/id', ' ')).toThrow(
        SerializationError,
      );
    });
  });

  describe('money', () => {
    it('needs a finite value and a currency code', () => {
      expect(money(10.5, 'SAR')).toEqual({ value: 10.5, currency: 'SAR' });
      expect(() => money(Number.NaN, 'SAR')).toThrow(SerializationError);
      expect(() => money(1, '')).toThrow(SerializationError);
      expect(() => money(1, 'sar')).toThrow(SerializationError);
    });
    it('keeps a zero amount', () => {
      expect(money(0, 'SAR').value).toBe(0);
    });
  });

  describe('dates', () => {
    it('requires a complete, real date', () => {
      expect(completeDate('2026-02-28')).toBe('2026-02-28');
      expect(() => completeDate('2026-02')).toThrow(SerializationError);
      expect(() => completeDate('2026-02-30')).toThrow(SerializationError);
    });
    it('requires a time zone and seconds', () => {
      expect(dateTimeWithZone('2026-11-28T10:00:00Z')).toBeTruthy();
      expect(dateTimeWithZone('2026-11-28T10:00:00+03:00')).toBeTruthy();
      expect(() => dateTimeWithZone('2026-11-28T10:00:00')).toThrow(
        SerializationError,
      );
      expect(() => dateTimeWithZone('2026-11-28T10:00Z')).toThrow(
        SerializationError,
      );
    });
    it('formats an instant to the second with Z', () => {
      expect(toInstant(new Date('2026-11-28T10:00:00.789Z'))).toBe(
        '2026-11-28T10:00:00Z',
      );
    });
  });

  describe('codings', () => {
    it('allows at most two codings', () => {
      expect(
        codeableConcept([{ code: 'a' }, { code: 'b' }]).coding,
      ).toHaveLength(2);
      expect(() =>
        codeableConcept([{ code: 'a' }, { code: 'b' }, { code: 'c' }]),
      ).toThrow(SerializationError);
    });
  });

  describe('arrays and empty elements', () => {
    it('keeps an array with one element as an array', () => {
      expect(stripEmpty({ a: ['x'] })).toEqual({ a: ['x'] });
    });
    it('removes null, empty strings, empty objects and empty arrays', () => {
      expect(
        stripEmpty({ a: null, b: '', c: {}, d: [], e: [null, ''], f: 'ok' }),
      ).toEqual({ f: 'ok' });
    });
    it('keeps 0 and false', () => {
      expect(stripEmpty({ n: 0, b: false })).toEqual({ n: 0, b: false });
    });
    it('refuses to serialize an empty resource', () => {
      expect(() => toBytes({ a: null })).toThrow(SerializationError);
    });
    it('serializes to compact UTF-8 bytes', () => {
      expect(toBytes({ a: 1, b: ['x'] }).toString('utf8')).toBe(
        '{"a":1,"b":["x"]}',
      );
    });
  });

  describe('maximum lengths', () => {
    it('are UNKNOWN today and therefore not enforced', () => {
      for (const v of Object.values(MAX_LENGTHS)) expect(v).toBeNull();
      expect(() => assertMaxLength('string', 'x'.repeat(100000))).not.toThrow();
    });
    it('are enforced once a limit is recorded', () => {
      const saved = MAX_LENGTHS.string;
      MAX_LENGTHS.string = 5;
      try {
        expect(() => assertMaxLength('string', '123456')).toThrow(
          SerializationError,
        );
        expect(() => assertMaxLength('string', '12345')).not.toThrow();
      } finally {
        MAX_LENGTHS.string = saved;
      }
    });
  });

  describe('time comparison (±15 minutes)', () => {
    it('accepts exactly the tolerance and refuses beyond it', () => {
      const base = new Date('2026-11-28T10:00:00Z');
      expect(
        withinTolerance(base, new Date(base.getTime() + TIME_TOLERANCE_MS)),
      ).toBe(true);
      expect(
        withinTolerance(base, new Date(base.getTime() - TIME_TOLERANCE_MS)),
      ).toBe(true);
      expect(
        withinTolerance(base, new Date(base.getTime() + TIME_TOLERANCE_MS + 1)),
      ).toBe(false);
    });
    it('refuses an unparsable time', () => {
      expect(withinTolerance('nope', new Date())).toBe(false);
    });
  });

  describe('property: serialization never leaves an empty element', () => {
    it('holds over generated synthetic shapes', () => {
      const shapes: unknown[] = [];
      for (let i = 0; i < 200; i += 1) {
        shapes.push({
          id: i % 3 === 0 ? '' : `id-${i}`,
          list: i % 2 === 0 ? [] : [{ x: i % 5 === 0 ? null : i }],
          nested: { a: i % 4 === 0 ? {} : { b: 'v' } },
        });
      }
      const hasEmpty = (v: unknown): boolean => {
        if (v === null || v === '') return true;
        if (Array.isArray(v)) return v.length === 0 || v.some(hasEmpty);
        if (typeof v === 'object' && v) {
          const e = Object.values(v);
          return e.length === 0 || e.some(hasEmpty);
        }
        return false;
      };
      for (const s of shapes) {
        const cleaned = stripEmpty(s);
        if (cleaned !== undefined) expect(hasEmpty(cleaned)).toBe(false);
      }
    });
  });
});
