import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { ServiceCategoryService } from './service-category.service';
import { QueryServiceCategoriesDto } from './dto/query-service-categories.dto';
import { SetCategorySelectionDto } from './dto/set-category-selection.dto';

import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ActiveTenantGuard } from '../../core/tenant-context/active-tenant.guard';
import { RequireActiveSubscription } from '../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../subscription-billing/feature-registry';

const S_ERROR = {
  type: 'object',
  properties: {
    statusCode: { type: 'number' },
    errorCode: { type: 'string' },
    message: { type: 'string' },
    requestId: { type: 'string', format: 'uuid' },
    timestamp: { type: 'string', format: 'date-time' },
  },
};

/**
 * Service categories. Guarded by PermissionsGuard + ActiveTenantGuard; tenant id
 * always from TenantContext (never request input). Reuses the existing granular
 * `services.*` permission family.
 *
 * NOTE: this controller is registered BEFORE ServiceController in the module so
 * the static `services/categories` path is never shadowed by `services/:id`.
 */
@ApiTags('Service Categories')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.SERVICES)
@Controller('services/categories')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class ServiceCategoryController {
  constructor(
    private readonly categories: ServiceCategoryService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'List service categories',
    description:
      '**Protected — `services.read`. Clinic active.** Tenant-scoped, newest first, optional name search + active filter + pagination.',
  })
  @ApiOkResponse({
    description: 'Paginated categories: `{ data, total, page, limit }`.',
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `services.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @Get()
  @RequirePermissions(PERMISSION.SERVICES_READ)
  list(@Query() query: QueryServiceCategoriesDto) {
    return this.categories.list(this.ctx.requireTenantId(), query);
  }

  @ApiOperation({
    summary: 'Get a service category',
    description:
      "**Protected — `services.read`. Clinic active.** Another tenant's category returns 404.",
  })
  @ApiParam({
    name: 'id',
    description: 'Category UUID',
    type: 'string',
    format: 'uuid',
  })
  @ApiOkResponse({ description: 'Category details.' })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `services.read`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'Category not found in this tenant.',
    schema: S_ERROR,
  })
  @Get(':id')
  @RequirePermissions(PERMISSION.SERVICES_READ)
  getDetails(@Param('id', ParseUUIDPipe) id: string) {
    return this.categories.getDetails(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary: 'Select / deselect categories for this clinic',
    description:
      "**Protected — `services.update`. Clinic active.** Bulk-sets the clinic's own selection from the specialty directory (stored as `is_active`). Selecting a subcategory also selects its main category; deselecting a main category also deselects its subcategories. 404 if any id is not this clinic's (nothing changes); 409 when deselecting a category that still owns services.",
  })
  @ApiOkResponse({
    description: 'Applied: `{ selected, changed, affectedIds }`.',
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid access token.',
    schema: S_ERROR,
  })
  @ApiForbiddenResponse({
    description: 'Caller lacks `services.update`, or clinic inactive.',
    schema: S_ERROR,
  })
  @ApiNotFoundResponse({
    description: 'A category id is not in this tenant.',
    schema: S_ERROR,
  })
  @ApiConflictResponse({
    description: 'A category to deselect still owns services.',
    schema: S_ERROR,
  })
  @Post('selection')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSION.SERVICES_UPDATE)
  setSelection(@Body() dto: SetCategorySelectionDto) {
    return this.categories.setSelection(
      this.ctx.requireTenantId(),
      dto.ids,
      dto.selected,
    );
  }
}
