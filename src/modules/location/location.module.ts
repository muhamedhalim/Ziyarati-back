import { Module } from '@nestjs/common';

import { GeocodeController } from './geocode.controller';
import { GeocodeService } from './geocode.service';
import { GEOCODER } from './geocoder.types';
import { GeoapifyGeocoder } from './geoapify.geocoder';

/**
 * Address lookup for the branch map picker. `GEOCODER` is the single seam to a
 * vendor: to change provider, bind another `GeocoderPort` here.
 * `TenantRateLimiterService` and `TenantContextService` come from the global
 * Queue / tenant-context modules, as in the other tenant-scoped controllers.
 */
@Module({
  controllers: [GeocodeController],
  providers: [
    GeocodeService,
    GeoapifyGeocoder,
    { provide: GEOCODER, useExisting: GeoapifyGeocoder },
  ],
  exports: [GeocodeService],
})
export class LocationModule {}
