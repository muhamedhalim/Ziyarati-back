import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';

import { RequireAnyPermission } from '../auth/decorators/require-any-permission.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';
import {
  GeocodeReverseQueryDto,
  GeocodeSearchQueryDto,
} from './dto/geocode-query.dto';
import { GeocodeService } from './geocode.service';
import { NormalizedAddress } from './geocoder.types';

/**
 * Address lookup behind the branch map picker. The provider key lives only on
 * the server; the browser talks to this proxy, which authorises the caller,
 * meters the tenant and normalises the vendor payload.
 *
 * Open to exactly the people who can create or edit a branch. The tenant is
 * taken from the authenticated principal and used ONLY as the rate-limit key -
 * no tenant, clinic or branch id is accepted from the request, and nothing is
 * read or written in the database.
 */
@ApiTags('Branches')
@RequireFeature(FeatureKey.BRANCHES)
@Controller('geocode')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@ApiBearerAuth('JWT-auth')
export class GeocodeController {
  constructor(
    private readonly geocode: GeocodeService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Search addresses and places (branch map picker)',
    description:
      '**Protected - `branches.create`, `branches.update` or `branches.update_own`.** Returns up to 6 normalised matches. `biasLat`/`biasLng` rank results near the map centre but never filter them.',
  })
  @ApiOkResponse({ description: 'Normalised matches (possibly empty).' })
  @ApiForbiddenResponse({ description: 'Caller cannot manage branches.' })
  @ApiTooManyRequestsResponse({
    description: 'Per-clinic lookup limit reached.',
  })
  @Get('search')
  @RequireAnyPermission(
    PERMISSION.BRANCHES_CREATE,
    PERMISSION.BRANCHES_UPDATE,
    PERMISSION.BRANCHES_UPDATE_OWN,
  )
  async search(
    @Query() q: GeocodeSearchQueryDto,
  ): Promise<{ results: NormalizedAddress[] }> {
    const results = await this.geocode.search(this.ctx.requireTenantId(), {
      query: q.q,
      language: q.lang,
      biasLat: q.biasLat,
      biasLng: q.biasLng,
    });
    return { results };
  }

  @ApiOperation({
    summary: 'Reverse-geocode a map point (branch map picker)',
    description:
      '**Protected - `branches.create`, `branches.update` or `branches.update_own`.** Returns the normalised address at the point, or `result: null` when the provider knows nothing there.',
  })
  @ApiOkResponse({ description: 'Normalised address or null.' })
  @ApiForbiddenResponse({ description: 'Caller cannot manage branches.' })
  @ApiTooManyRequestsResponse({
    description: 'Per-clinic lookup limit reached.',
  })
  @Get('reverse')
  @RequireAnyPermission(
    PERMISSION.BRANCHES_CREATE,
    PERMISSION.BRANCHES_UPDATE,
    PERMISSION.BRANCHES_UPDATE_OWN,
  )
  async reverse(
    @Query() q: GeocodeReverseQueryDto,
  ): Promise<{ result: NormalizedAddress | null }> {
    const result = await this.geocode.reverse(this.ctx.requireTenantId(), {
      lat: q.lat,
      lng: q.lng,
      language: q.lang,
    });
    return { result };
  }
}
