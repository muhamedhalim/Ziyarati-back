import {
  normalizeGeoapifyCollection,
  normalizeGeoapifyFeature,
} from './geoapify.normalizer';

const full = {
  type: 'Feature',
  properties: {
    lat: 24.7136,
    lon: 46.6753,
    formatted: 'King Fahd Road 7, Al Olaya, Riyadh 12211, Saudi Arabia',
    country: 'Saudi Arabia',
    country_code: 'sa',
    city: 'Riyadh',
    suburb: 'Al Olaya',
    street: 'King Fahd Road',
    housenumber: '7',
    postcode: '12211',
  },
};

describe('normalizeGeoapifyFeature', () => {
  it('maps a complete address', () => {
    expect(normalizeGeoapifyFeature(full)).toEqual({
      latitude: 24.7136,
      longitude: 46.6753,
      formattedAddress:
        'King Fahd Road 7, Al Olaya, Riyadh 12211, Saudi Arabia',
      country: 'Saudi Arabia',
      countryCode: 'SA',
      city: 'Riyadh',
      district: 'Al Olaya',
      street: 'King Fahd Road',
      houseNumber: '7',
      postalCode: '12211',
    });
  });

  it('keeps Arabic text as returned', () => {
    const r = normalizeGeoapifyFeature({
      properties: {
        lat: 21.5,
        lon: 39.2,
        city: 'جدة',
        suburb: 'الحمراء',
        country: 'المملكة العربية السعودية',
        country_code: 'sa',
      },
    });
    expect(r).toMatchObject({
      city: 'جدة',
      district: 'الحمراء',
      countryCode: 'SA',
    });
  });

  it('missing city: falls back to town / village / municipality / county, else null', () => {
    const base = { lat: 1, lon: 2 };
    expect(
      normalizeGeoapifyFeature({ properties: { ...base, town: 'T' } })?.city,
    ).toBe('T');
    expect(
      normalizeGeoapifyFeature({ properties: { ...base, village: 'V' } })?.city,
    ).toBe('V');
    expect(
      normalizeGeoapifyFeature({ properties: { ...base, county: 'C' } })?.city,
    ).toBe('C');
    expect(normalizeGeoapifyFeature({ properties: base })?.city).toBeNull();
  });

  it('missing street and district become null without failing', () => {
    const r = normalizeGeoapifyFeature({
      properties: { lat: 24, lon: 46, city: 'Riyadh', country_code: 'sa' },
    });
    expect(r).toMatchObject({
      street: null,
      district: null,
      houseNumber: null,
      postalCode: null,
    });
  });

  it('district falls back across suburb / district / neighbourhood / quarter', () => {
    const base = { lat: 1, lon: 2 };
    expect(
      normalizeGeoapifyFeature({ properties: { ...base, neighbourhood: 'N' } })
        ?.district,
    ).toBe('N');
    expect(
      normalizeGeoapifyFeature({ properties: { ...base, quarter: 'Q' } })
        ?.district,
    ).toBe('Q');
  });

  it('district also reads city_district / borough, and the name of a neighbourhood-typed result', () => {
    const base = { lat: 1, lon: 2 };
    expect(
      normalizeGeoapifyFeature({ properties: { ...base, city_district: 'حي النخيل' } })
        ?.district,
    ).toBe('حي النخيل');
    expect(
      normalizeGeoapifyFeature({ properties: { ...base, borough: 'B' } })
        ?.district,
    ).toBe('B');
    expect(
      normalizeGeoapifyFeature({
        properties: { ...base, result_type: 'suburb', name: 'Al Malqa' },
      })?.district,
    ).toBe('Al Malqa');
    // the name of a non-neighbourhood result (a city) is never a district
    expect(
      normalizeGeoapifyFeature({
        properties: { ...base, result_type: 'city', name: 'Riyadh' },
      })?.district,
    ).toBeNull();
  });

  it('falls back to geometry coordinates when properties omit lat/lon', () => {
    const r = normalizeGeoapifyFeature({
      properties: {},
      geometry: { type: 'Point', coordinates: [46.6, 24.7] },
    });
    expect(r).toMatchObject({ latitude: 24.7, longitude: 46.6 });
  });

  it('rejects a feature with no usable or out-of-range point', () => {
    expect(normalizeGeoapifyFeature({ properties: { city: 'X' } })).toBeNull();
    expect(
      normalizeGeoapifyFeature({ properties: { lat: 95, lon: 10 } }),
    ).toBeNull();
    expect(
      normalizeGeoapifyFeature({ properties: { lat: 10, lon: 190 } }),
    ).toBeNull();
    expect(normalizeGeoapifyFeature(null)).toBeNull();
    expect(normalizeGeoapifyFeature('x')).toBeNull();
  });

  it('drops an invalid country code and clamps overlong strings', () => {
    const r = normalizeGeoapifyFeature({
      properties: {
        lat: 1,
        lon: 2,
        country_code: 'SAU',
        district: 'x'.repeat(500),
      },
    });
    expect(r?.countryCode).toBeNull();
    expect(r?.district?.length).toBe(150);
  });
});

describe('normalizeGeoapifyCollection', () => {
  it('maps features and skips unusable ones', () => {
    const r = normalizeGeoapifyCollection({
      features: [full, { properties: {} }, full],
    });
    expect(r).toHaveLength(2);
  });

  it('empty collection is an empty list; a malformed body is null', () => {
    expect(normalizeGeoapifyCollection({ features: [] })).toEqual([]);
    expect(normalizeGeoapifyCollection({})).toBeNull();
    expect(normalizeGeoapifyCollection(null)).toBeNull();
    expect(normalizeGeoapifyCollection('<html>')).toBeNull();
  });
});
