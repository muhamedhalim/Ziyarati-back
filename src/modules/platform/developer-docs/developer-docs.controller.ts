import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeController } from '@nestjs/swagger';

import { RequireAnyPermission } from '../../auth/decorators/require-any-permission.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { ActiveTenantGuard } from '../../../core/tenant-context/active-tenant.guard';
import { RequireFeature } from '../../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../../subscription-billing/feature-registry';
import { AppError, ErrorCode } from '../../../common/errors';

import { DeveloperDocsRegistry } from './developer-docs.registry';
import type { DeveloperDocsBundle } from './developer-docs.types';

/**
 * The Integration API reference shown inside the dashboard's Developer page.
 *
 * This REPLACES the public `/docs/integrations` Swagger page, which is off in
 * production by design: an unauthenticated route map is reconnaissance for an
 * attacker and buys the integrator nothing the signed-in owner does not
 * already have. Here the same document is served only to a signed-in user who
 * can already open the Developer page (any of the permissions that gate its
 * tabs), on a clinic whose plan includes integrations.
 *
 * It is documentation, not an API surface: read-only, no tenant data, no
 * secrets, no "try it" proxy — the documented routes stay protected by their
 * own API-key / scope / tenant guards exactly as before. An API key cannot call
 * this route (it is not an `@ApiKeyRoute`), and it is excluded from every
 * public OpenAPI document.
 */
@ApiExcludeController()
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.INTEGRATIONS)
@Controller('platform/developer-docs')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
export class DeveloperDocsController {
  constructor(private readonly registry: DeveloperDocsRegistry) {}

  @RequireAnyPermission(
    PERMISSION.PLATFORM_API_KEYS_READ,
    PERMISSION.PLATFORM_INTEGRATIONS_READ,
    PERMISSION.PLATFORM_WEBHOOKS_OUTBOUND_READ,
    PERMISSION.PLATFORM_API_LOGS_READ,
  )
  @Get()
  get(): DeveloperDocsBundle {
    const bundle = this.registry.get();
    if (!bundle) {
      throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, {
        message: 'Developer documentation is not available',
      });
    }
    return bundle;
  }
}
