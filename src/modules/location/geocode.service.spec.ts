import { ConfigService } from '@nestjs/config';

import { ErrorCode } from '../../common/errors';
import { GeocodeService } from './geocode.service';
import { GeocoderPort } from './geocoder.types';
import { TenantRateLimiterService } from '../../queue/tenant-rate-limiter.service';

describe('GeocodeService', () => {
  let geocoder: jest.Mocked<GeocoderPort>;
  let limiter: { consume: jest.Mock };
  let service: GeocodeService;

  beforeEach(() => {
    geocoder = {
      search: jest.fn().mockResolvedValue([]),
      reverse: jest.fn().mockResolvedValue(null),
    };
    limiter = { consume: jest.fn().mockResolvedValue({ allowed: true }) };
    service = new GeocodeService(
      geocoder,
      limiter as unknown as TenantRateLimiterService,
      {
        get: (k: string) =>
          k === 'GEOCODER_RATE_LIMIT_PER_MIN' ? 30 : undefined,
      } as unknown as ConfigService,
    );
  });

  it('meters per tenant using the configured rate', async () => {
    await service.search('t1', { query: 'riyadh', language: 'en' });
    expect(limiter.consume).toHaveBeenCalledWith('t1', 'geocode', {
      ratePerMinute: 30,
    });
  });

  it('refuses with RATE_LIMITED when the tenant is over its rate and does not call the provider', async () => {
    limiter.consume.mockResolvedValue({
      allowed: false,
      reason: 'RATE',
      retryAfterMs: 500,
    });
    await expect(
      service.reverse('t1', { lat: 1, lng: 1, language: 'en' }),
    ).rejects.toMatchObject({
      code: ErrorCode.RATE_LIMITED,
    });
    expect(geocoder.reverse).not.toHaveBeenCalled();
  });

  it('fails closed (unavailable) when the limiter itself is down', async () => {
    limiter.consume.mockRejectedValue(new Error('redis down'));
    await expect(
      service.search('t1', { query: 'abc', language: 'ar' }),
    ).rejects.toMatchObject({
      code: ErrorCode.SERVICE_UNAVAILABLE,
    });
    expect(geocoder.search).not.toHaveBeenCalled();
  });

  it.each([
    [91, 0],
    [-91, 0],
    [0, 181],
    [NaN, 0],
    [0, Infinity],
  ])(
    'rejects invalid coordinates (%s, %s) before spending quota',
    async (lat, lng) => {
      await expect(
        service.reverse('t1', { lat, lng, language: 'en' }),
      ).rejects.toMatchObject({
        code: ErrorCode.BAD_REQUEST,
      });
      expect(limiter.consume).not.toHaveBeenCalled();
    },
  );

  it('uses a bias only when both halves are present', async () => {
    await service.search('t1', { query: 'abc', language: 'en', biasLat: 24 });
    expect(geocoder.search.mock.calls[0][0].bias).toBeUndefined();
    await service.search('t1', {
      query: 'abc',
      language: 'en',
      biasLat: 24,
      biasLng: 46,
    });
    expect(geocoder.search.mock.calls[1][0].bias).toEqual({
      latitude: 24,
      longitude: 46,
    });
  });
});
