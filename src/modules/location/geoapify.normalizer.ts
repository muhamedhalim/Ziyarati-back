import { NormalizedAddress } from './geocoder.types';

type Props = Record<string, unknown>;

/** First non-blank string among `keys`, trimmed and length-clamped. */
function pick(props: Props, keys: string[], max = 200): string | null {
  for (const key of keys) {
    const v = props[key];
    if (typeof v === 'string') {
      const t = v.trim().replace(/\s+/g, ' ');
      if (t) return t.slice(0, max);
    }
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return null;
}

/** Geoapify keys that can carry a neighbourhood, most specific first. */
const DISTRICT_KEYS = [
  'suburb',
  'neighbourhood',
  'neighborhood',
  'district',
  'quarter',
  'city_district',
  'borough',
  'residential',
];
/** `result_type` values whose own `name` IS the neighbourhood. */
const DISTRICT_RESULT_TYPES = new Set([
  'suburb',
  'district',
  'neighbourhood',
  'quarter',
]);

/**
 * Neighbourhood for a feature. Saudi results frequently omit `suburb` and put
 * the name in `neighbourhood`/`district`/`city_district`, or (when the point
 * resolves to the neighbourhood itself) only in `name`. The city/region is
 * never accepted as a neighbourhood.
 */
function pickDistrict(props: Props): string | null {
  const direct = pick(props, DISTRICT_KEYS, 150);
  if (direct) return direct;
  const type = props.result_type;
  if (typeof type === 'string' && DISTRICT_RESULT_TYPES.has(type)) {
    return pick(props, ['name'], 150);
  }
  return null;
}

function finite(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * Maps ONE Geoapify GeoJSON feature to {@link NormalizedAddress}.
 *
 * Geoapify names the locality differently by place size (`city`, `town`,
 * `village`, `municipality`, ...) and the sub-locality differently by country
 * (`suburb`, `district`, `neighbourhood`, `quarter`), so each output field is a
 * fallback chain. Anything absent becomes `null`. Returns `null` only when the
 * feature has no usable point, since a result without coordinates is useless to
 * a map picker.
 */
export function normalizeGeoapifyFeature(
  feature: unknown,
): NormalizedAddress | null {
  if (!feature || typeof feature !== 'object') return null;
  const f = feature as { properties?: unknown; geometry?: unknown };
  const props: Props =
    f.properties && typeof f.properties === 'object'
      ? (f.properties as Props)
      : {};

  let latitude = finite(props.lat);
  let longitude = finite(props.lon);
  if (latitude === null || longitude === null) {
    const coords = (f.geometry as { coordinates?: unknown } | undefined)
      ?.coordinates;
    if (Array.isArray(coords)) {
      longitude = finite(coords[0]);
      latitude = finite(coords[1]);
    }
  }
  if (
    latitude === null ||
    longitude === null ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }

  const countryCodeRaw = pick(props, ['country_code'], 8);
  return {
    latitude: round7(latitude),
    longitude: round7(longitude),
    formattedAddress: pick(props, ['formatted', 'address_line1'], 500),
    country: pick(props, ['country'], 100),
    countryCode:
      countryCodeRaw && /^[A-Za-z]{2}$/.test(countryCodeRaw)
        ? countryCodeRaw.toUpperCase()
        : null,
    city: pick(
      props,
      ['city', 'town', 'village', 'municipality', 'county'],
      100,
    ),
    district: pickDistrict(props),
    street: pick(props, ['street'], 200),
    houseNumber: pick(props, ['housenumber'], 30),
    postalCode: pick(props, ['postcode'], 20),
  };
}

/** Maps a GeoJSON `FeatureCollection` body; malformed input yields `null`. */
export function normalizeGeoapifyCollection(
  body: unknown,
): NormalizedAddress[] | null {
  if (!body || typeof body !== 'object') return null;
  const features = (body as { features?: unknown }).features;
  if (!Array.isArray(features)) return null;
  return features
    .map(normalizeGeoapifyFeature)
    .filter((a): a is NormalizedAddress => a !== null);
}

function round7(n: number): number {
  return Math.round(n * 1e7) / 1e7;
}
