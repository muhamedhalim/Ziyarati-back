import { ConfigService } from '@nestjs/config';

import { GeoapifyGeocoder } from './geoapify.geocoder';

const KEY = 'SECRET-KEY-123';

function make(overrides: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    GEOAPIFY_API_KEY: KEY,
    GEOAPIFY_API_BASE: 'https://api.geoapify.test',
    GEOCODER_TIMEOUT_MS: 50,
    ...overrides,
  };
  const config = { get: (k: string) => values[k] } as unknown as ConfigService;
  return new GeoapifyGeocoder(config);
}

const okBody = {
  features: [
    {
      properties: { lat: 24.7, lon: 46.6, city: 'Riyadh', country_code: 'sa' },
    },
  ],
};

function respond(status: number, body: unknown) {
  return {
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

describe('GeoapifyGeocoder', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  async function failure(p: Promise<unknown>) {
    try {
      await p;
    } catch (e) {
      return e as {
        publicContext?: { geocode?: { kind?: string } };
        message: string;
        internalContext?: unknown;
      };
    }
    throw new Error('expected a failure');
  }

  it('reverse: calls the configured host, never follows redirects, returns the normalised address', async () => {
    fetchMock.mockResolvedValue(respond(200, okBody));
    const r = await make().reverse({
      latitude: 24.7,
      longitude: 46.6,
      language: 'ar',
    });
    expect(r).toMatchObject({
      latitude: 24.7,
      city: 'Riyadh',
      countryCode: 'SA',
    });
    const [url, init] = fetchMock.mock.calls[0];
    const u = new URL(url);
    expect(u.origin).toBe('https://api.geoapify.test');
    expect(u.pathname).toBe('/v1/geocode/reverse');
    expect(u.searchParams.get('lat')).toBe('24.7');
    expect(u.searchParams.get('lang')).toBe('ar');
    expect(init.redirect).toBe('error');
  });

  it('reverse: no result is null, not an error', async () => {
    fetchMock.mockResolvedValue(respond(200, { features: [] }));
    expect(
      await make().reverse({ latitude: 0, longitude: 0, language: 'en' }),
    ).toBeNull();
  });

  it('search: encodes the text and sends a proximity bias', async () => {
    fetchMock.mockResolvedValue(respond(200, okBody));
    const r = await make().search({
      query: 'a&apiKey=evil #x',
      language: 'en',
      bias: { latitude: 24, longitude: 46 },
      limit: 6,
    });
    expect(r).toHaveLength(1);
    const u = new URL(fetchMock.mock.calls[0][0]);
    expect(u.pathname).toBe('/v1/geocode/autocomplete');
    expect(u.searchParams.get('text')).toBe('a&apiKey=evil #x');
    expect(u.searchParams.get('apiKey')).toBe(KEY);
    expect(u.searchParams.get('bias')).toBe('proximity:46,24');
  });

  it('is "not_configured" without a key and never calls the provider', async () => {
    const e = await failure(
      make({ GEOAPIFY_API_KEY: '' }).reverse({
        latitude: 1,
        longitude: 1,
        language: 'en',
      }),
    );
    expect(e.publicContext?.geocode?.kind).toBe('not_configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps 429 to rate_limited', async () => {
    fetchMock.mockResolvedValue(respond(429, ''));
    const e = await failure(
      make().reverse({ latitude: 1, longitude: 1, language: 'en' }),
    );
    expect(e.publicContext?.geocode?.kind).toBe('rate_limited');
  });

  it.each([401, 403])(
    'maps provider %s to invalid_credentials',
    async (status) => {
      fetchMock.mockResolvedValue(respond(status, ''));
      const e = await failure(
        make().reverse({ latitude: 1, longitude: 1, language: 'en' }),
      );
      expect(e.publicContext?.geocode?.kind).toBe('invalid_credentials');
      expect(JSON.stringify(e)).not.toContain('apiKey');
    },
  );

  it.each([500, 502])('maps provider %s to unavailable', async (status) => {
    fetchMock.mockResolvedValue(respond(status, ''));
    const e = await failure(
      make().reverse({ latitude: 1, longitude: 1, language: 'en' }),
    );
    expect(e.publicContext?.geocode?.kind).toBe('unavailable');
  });

  it('maps a timeout (abort) to timeout', async () => {
    fetchMock.mockImplementation(
      (_u: string, init: { signal: AbortSignal }) =>
        new Promise((_res, rej) =>
          init.signal.addEventListener('abort', () =>
            rej(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          ),
        ),
    );
    const e = await failure(
      make().reverse({ latitude: 1, longitude: 1, language: 'en' }),
    );
    expect(e.publicContext?.geocode?.kind).toBe('timeout');
  });

  it('maps a network failure to unavailable', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const e = await failure(
      make().reverse({ latitude: 1, longitude: 1, language: 'en' }),
    );
    expect(e.publicContext?.geocode?.kind).toBe('unavailable');
  });

  it('maps a non-JSON or malformed body to unavailable', async () => {
    fetchMock.mockResolvedValue(respond(200, '<html>oops</html>'));
    expect(
      (
        await failure(
          make().reverse({ latitude: 1, longitude: 1, language: 'en' }),
        )
      ).publicContext?.geocode?.kind,
    ).toBe('unavailable');
    fetchMock.mockResolvedValue(respond(200, { nope: true }));
    expect(
      (
        await failure(
          make().reverse({ latitude: 1, longitude: 1, language: 'en' }),
        )
      ).publicContext?.geocode?.kind,
    ).toBe('unavailable');
  });

  it('never leaks the API key (the URL carries it) through the error', async () => {
    fetchMock.mockRejectedValue(
      new TypeError(`fetch failed for https://x/?apiKey=${KEY}`),
    );
    const e = await failure(
      make().reverse({ latitude: 1, longitude: 1, language: 'en' }),
    );
    expect(
      JSON.stringify({
        m: e.message,
        p: e.publicContext,
        i: e.internalContext,
      }),
    ).not.toContain(KEY);
  });
});
