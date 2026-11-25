import { normalizeCurrencyCode } from './currency-code.util';

describe('normalizeCurrencyCode', () => {
  it.each([
    ['SAR', 'SAR'],
    [' aed ', 'AED'],
    ['usd', 'USD'],
  ])('accepts %j as %s', (input, expected) => {
    expect(normalizeCurrencyCode(input)).toBe(expected);
  });

  it.each(['', '  ', 'SA', 'SARX', 'Saudi Riyal', 'S4R', 'ريال', 'US$'])(
    'rejects %j',
    (input) => {
      expect(normalizeCurrencyCode(input)).toBeNull();
    },
  );

  it.each([undefined, null, 123, {}])('rejects non-string %p', (input) => {
    expect(normalizeCurrencyCode(input)).toBeNull();
  });
});
