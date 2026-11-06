import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AppError, ErrorCode } from '../../common/errors';
import { TenantRateLimiterService } from '../../queue/tenant-rate-limiter.service';
import { geocodeError } from './geocode-error';
import { GEOCODER } from './geocoder.types';
import type {
  GeocodeLanguage,
  GeocoderPort,
  NormalizedAddress,
} from './geocoder.types';

const DEFAULT_RATE_PER_MINUTE = 60;
const SEARCH_LIMIT = 6;
/** Bucket name inside the tenant's rate-limit key space. */
const RATE_SCOPE = 'geocode';

/**
 * Tenant-scoped front door to the geocoder. It owns the two things the vendor
 * adapter must not: WHO may spend the provider's quota (a per-tenant token
 * bucket, because behind the web proxy the client IP is not a usable key) and
 * the policy for a limiter outage.
 *
 * Limiter outage = fail CLOSED. The provider is paid per call, and the form
 * keeps working by hand, so refusing lookups while Redis is down costs a little
 * convenience, whereas failing open would leave the bill unmetered.
 *
 * Deliberately NO server-side cache: a cache needs a key, TTL, invalidation and
 * a failure mode. Address lookups for a map pin are low-volume and the client
 * already de-duplicates identical coordinates within a dialog.
 */
@Injectable()
export class GeocodeService {
  private readonly logger = new Logger(GeocodeService.name);

  constructor(
    @Inject(GEOCODER) private readonly geocoder: GeocoderPort,
    private readonly limiter: TenantRateLimiterService,
    private readonly config: ConfigService,
  ) {}

  async search(
    tenantId: string,
    input: {
      query: string;
      language: GeocodeLanguage;
      biasLat?: number;
      biasLng?: number;
    },
  ): Promise<NormalizedAddress[]> {
    await this.admit(tenantId);
    // A bias needs both halves; one alone is meaningless, so it is dropped.
    const bias =
      input.biasLat !== undefined && input.biasLng !== undefined
        ? { latitude: input.biasLat, longitude: input.biasLng }
        : undefined;
    return this.geocoder.search({
      query: input.query,
      language: input.language,
      bias,
      limit: SEARCH_LIMIT,
    });
  }

  async reverse(
    tenantId: string,
    input: { lat: number; lng: number; language: GeocodeLanguage },
  ): Promise<NormalizedAddress | null> {
    if (
      !Number.isFinite(input.lat) ||
      !Number.isFinite(input.lng) ||
      Math.abs(input.lat) > 90 ||
      Math.abs(input.lng) > 180
    ) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Invalid coordinates',
      });
    }
    await this.admit(tenantId);
    return this.geocoder.reverse({
      latitude: input.lat,
      longitude: input.lng,
      language: input.language,
    });
  }

  private async admit(tenantId: string): Promise<void> {
    const perMinute =
      this.config.get<number>('GEOCODER_RATE_LIMIT_PER_MIN') ??
      DEFAULT_RATE_PER_MINUTE;
    let decision;
    try {
      decision = await this.limiter.consume(tenantId, RATE_SCOPE, {
        ratePerMinute: perMinute,
      });
    } catch (err) {
      this.logger.warn({
        message: 'geocode limiter unavailable - refusing lookup',
        error: (err as Error)?.name,
      });
      throw geocodeError('unavailable', err);
    }
    if (!decision.allowed) throw geocodeError('rate_limited');
  }
}
