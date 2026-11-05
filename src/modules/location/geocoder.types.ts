/**
 * Provider-neutral shape every geocoder is normalised into. The branch form
 * (and nothing else) consumes this, so swapping the provider never touches the
 * frontend. EVERY component is nullable: providers differ in what they return
 * and a missing piece must never break the form.
 */
export interface NormalizedAddress {
  latitude: number;
  longitude: number;
  /** One display line, in the requested language where the provider supports it. */
  formattedAddress: string | null;
  country: string | null;
  /** ISO 3166-1 alpha-2, upper case. */
  countryCode: string | null;
  city: string | null;
  /** District / neighbourhood / suburb. */
  district: string | null;
  street: string | null;
  houseNumber: string | null;
  postalCode: string | null;
}

export type GeocodeLanguage = 'ar' | 'en';

export interface GeocodeSearchInput {
  query: string;
  language: GeocodeLanguage;
  /** Optional ranking hint: the current map centre. Never a filter. */
  bias?: { latitude: number; longitude: number };
  limit: number;
}

export interface GeocodeReverseInput {
  latitude: number;
  longitude: number;
  language: GeocodeLanguage;
}

/** Why a geocode call failed - the only thing a client is told. */
export type GeocodeFailureKind =
  | 'not_configured'
  | 'invalid_credentials'
  | 'rate_limited'
  | 'timeout'
  | 'unavailable';

/**
 * The seam between the proxy and a vendor. One adapter per provider; the
 * service, controller and frontend know nothing about vendor payloads.
 */
export interface GeocoderPort {
  search(input: GeocodeSearchInput): Promise<NormalizedAddress[]>;
  reverse(input: GeocodeReverseInput): Promise<NormalizedAddress | null>;
}

export const GEOCODER = Symbol('GEOCODER');
