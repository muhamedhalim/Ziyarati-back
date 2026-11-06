import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { geocodeError } from './geocode-error';
import {
  GeocodeReverseInput,
  GeocodeSearchInput,
  GeocoderPort,
  NormalizedAddress,
} from './geocoder.types';
import { normalizeGeoapifyCollection } from './geoapify.normalizer';

const DEFAULT_BASE = 'https://api.geoapify.com';
const DEFAULT_TIMEOUT_MS = 5000;
/** A geocode answer is a few KB; anything near this is not one. */
const MAX_BODY_CHARS = 256 * 1024;

/**
 * Geoapify adapter: autocomplete search + reverse geocoding.
 *
 * Hardening, because the upstream URL carries the API key and the input is
 * user-typed text:
 *  - the host comes ONLY from server config (`GEOAPIFY_API_BASE`); user input
 *    is a query-string value, URL-encoded by `URLSearchParams`;
 *  - `redirect: 'error'` - a redirect is never followed to another host;
 *  - a hard timeout via `AbortController`;
 *  - the body is size-capped before it is parsed;
 *  - no retry (a retry is a second billable call; the user can just move again);
 *  - failures surface only as a {@link geocodeError} kind. Nothing from the
 *    fetch error (whose message can contain the URL, i.e. the key) is forwarded.
 */
@Injectable()
export class GeoapifyGeocoder implements GeocoderPort {
  constructor(private readonly config: ConfigService) {}

  async search(input: GeocodeSearchInput): Promise<NormalizedAddress[]> {
    const params = new URLSearchParams({
      text: input.query,
      lang: input.language,
      limit: String(input.limit),
      format: 'geojson',
    });
    if (input.bias) {
      params.set(
        'bias',
        `proximity:${input.bias.longitude},${input.bias.latitude}`,
      );
    }
    return (await this.call('/v1/geocode/autocomplete', params)) ?? [];
  }

  async reverse(input: GeocodeReverseInput): Promise<NormalizedAddress | null> {
    const params = new URLSearchParams({
      lat: String(input.latitude),
      lon: String(input.longitude),
      lang: input.language,
      limit: '1',
      format: 'geojson',
    });
    const results = await this.call('/v1/geocode/reverse', params);
    return results?.[0] ?? null;
  }

  private async call(
    path: string,
    params: URLSearchParams,
  ): Promise<NormalizedAddress[] | null> {
    const apiKey = (this.config.get<string>('GEOAPIFY_API_KEY') ?? '').trim();
    if (!apiKey) throw geocodeError('not_configured');
    const base = (
      this.config.get<string>('GEOAPIFY_API_BASE') || DEFAULT_BASE
    ).replace(/\/+$/, '');
    const timeoutMs =
      this.config.get<number>('GEOCODER_TIMEOUT_MS') ?? DEFAULT_TIMEOUT_MS;

    params.set('apiKey', apiKey);
    const url = `${base}${path}?${params.toString()}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status: number;
    let text: string;
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: controller.signal,
      });
      status = res.status;
      text = status >= 200 && status < 300 ? await res.text() : '';
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      throw geocodeError(
        name === 'AbortError' || name === 'TimeoutError'
          ? 'timeout'
          : 'unavailable',
        err,
      );
    } finally {
      clearTimeout(timer);
    }

    if (status === 429) throw geocodeError('rate_limited');
    // 401/403: the provider rejected OUR key (wrong, revoked or restricted). That
    // is an operator fix, so it gets its own kind; the status itself is not relayed.
    if (status === 401 || status === 403) {
      throw geocodeError('invalid_credentials');
    }
    // 5xx and anything else are the provider's problem: "unavailable".
    if (status < 200 || status >= 300) throw geocodeError('unavailable');
    if (text.length > MAX_BODY_CHARS) throw geocodeError('unavailable');

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw geocodeError('unavailable');
    }
    const normalized = normalizeGeoapifyCollection(body);
    if (normalized === null) throw geocodeError('unavailable');
    return normalized;
  }
}
