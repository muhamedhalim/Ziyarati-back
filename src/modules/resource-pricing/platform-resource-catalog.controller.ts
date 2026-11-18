import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ResourceCatalogAdminService } from './resource-catalog-admin.service';
import { UpdateResourcePriceDto } from './dto/update-resource-price.dto';
import { SetResourceCatalogActiveDto } from './dto/set-resource-catalog-active.dto';
import { QueryResourcePriceHistoryDto } from './dto/query-resource-price-history.dto';
import {
  CreateResourcePricePackageDto,
  UpdateResourcePricePackageDto,
} from './dto/resource-price-package.dto';

import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ROLE } from '../../rbac/rbac.constants';

/**
 * PLATFORM-ONLY pricing catalog control (super admin), Phase 2.1 — mirrors
 * `PlatformBillingAdminController`'s guard shape exactly
 * (`RolesGuard` + `@Roles(super_admin)`).
 */
@ApiTags('Platform Pricing Catalog (Super Admin)')
@ApiBearerAuth('JWT-auth')
@Controller('platform/resource-catalog')
@UseGuards(RolesGuard)
@Roles(ROLE.SUPER_ADMIN)
export class PlatformResourceCatalogController {
  constructor(private readonly catalog: ResourceCatalogAdminService) {}

  @ApiOperation({ summary: 'List the full catalog, including inactive/unpriced items' })
  @Get()
  listAll() {
    return this.catalog.listAll();
  }

  @ApiOperation({
    summary: 'Paginated price-change audit trail (plan §19 — the Price history tab)',
    description:
      'Optionally scoped to one item via ?itemKey=. Registered BEFORE :itemKey below so "/history" is never swallowed as an itemKey value.',
  })
  @Get('history')
  history(@Query() query: QueryResourcePriceHistoryDto) {
    return this.catalog.history(query);
  }

  @ApiOperation({
    summary: 'Edit an add-on package (quantity / total price / currency / active)',
    description:
      'Registered BEFORE :itemKey routes. Existing purchases are unaffected — each one snapshots its package at checkout.',
  })
  @Patch('packages/:packageId')
  updatePackage(
    @Param('packageId', new ParseUUIDPipe()) packageId: string,
    @Body() dto: UpdateResourcePricePackageDto,
  ) {
    return this.catalog.updatePackage(packageId, dto);
  }

  @ApiOperation({ summary: 'Archive an add-on package (soft delete — purchases keep their snapshot)' })
  @Delete('packages/:packageId')
  archivePackage(@Param('packageId', new ParseUUIDPipe()) packageId: string) {
    return this.catalog.archivePackage(packageId);
  }

  @ApiOperation({ summary: 'Get one catalog item by key' })
  @Get(':itemKey')
  get(@Param('itemKey') itemKey: string) {
    return this.catalog.getByKey(itemKey);
  }

  @ApiOperation({
    summary: 'Plan-coverage summary for one item',
    description:
      'How many active plans have a Finite / Unlimited / Not-configured limit for this item\'s plan column — the same numbers the publish gate checks.',
  })
  @Get(':itemKey/coverage')
  coverage(@Param('itemKey') itemKey: string) {
    return this.catalog.coverageFor(itemKey);
  }

  @ApiOperation({
    summary: 'Add a package (quantity + total price) to a fixed add-on type',
    description:
      'The admin sets the quantity and the TOTAL price directly; no unit price is used or derived. Only the six offered add-on types accept packages.',
  })
  @Post(':itemKey/packages')
  createPackage(
    @Param('itemKey') itemKey: string,
    @Body() dto: CreateResourcePricePackageDto,
  ) {
    return this.catalog.createPackage(itemKey, dto);
  }

  @ApiOperation({
    summary: "Update an add-on's display order",
    description:
      'Prices live on packages. item_key/kind/unit_label/unit_size are code-owned and not editable here.',
  })
  @Patch(':itemKey')
  updatePrice(
    @Param('itemKey') itemKey: string,
    @Body() dto: UpdateResourcePriceDto,
  ) {
    return this.catalog.updatePrice(itemKey, dto);
  }

  @ApiOperation({
    summary: 'Activate or deactivate an item',
    description:
      'Activating refuses (422) unless the item is priced, structurally sellable, and covered by at least one active plan. Deactivating is always allowed.',
  })
  @Post(':itemKey/active')
  @HttpCode(HttpStatus.OK)
  setActive(
    @Param('itemKey') itemKey: string,
    @Body() dto: SetResourceCatalogActiveDto,
  ) {
    return this.catalog.setActive(itemKey, dto.isActive);
  }
}
