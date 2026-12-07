import {
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { BranchScopeService } from '../../../core/branch-scope/branch-scope.service';
import { ActiveTenantGuard } from '../../../core/tenant-context/active-tenant.guard';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RequireActiveSubscription } from '../../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../../subscription-billing/feature-registry';

import { QueryZatcaDocumentsDto } from './dto/query-zatca-documents.dto';
import { ZatcaDocumentsService } from './zatca-documents.service';

/** The reported documents (spec 021). Tenant from the context, branches from the caller's scope. */
@ApiTags('E-invoicing')
@ApiBearerAuth('JWT-auth')
@RequireFeature(FeatureKey.PAYMENTS)
@Controller('zatca/documents')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
export class ZatcaDocumentsController {
  constructor(
    private readonly documents: ZatcaDocumentsService,
    private readonly branchScope: BranchScopeService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({ summary: 'List reported documents (`zatca.read`)' })
  @Get()
  @RequirePermissions(PERMISSION.ZATCA_READ)
  async list(@Query() query: QueryZatcaDocumentsDto) {
    const tenantId = this.ctx.requireTenantId();
    return this.documents.list(
      tenantId,
      await this.branchScope.resolveCurrent(tenantId),
      query,
    );
  }

  @ApiOperation({ summary: 'One document and its history (`zatca.read`)' })
  @Get('summary')
  @RequirePermissions(PERMISSION.ZATCA_READ)
  async summary() {
    const tenantId = this.ctx.requireTenantId();
    return this.documents.summary(
      tenantId,
      await this.branchScope.resolveCurrent(tenantId),
    );
  }

  @Get(':id')
  @RequirePermissions(PERMISSION.ZATCA_READ)
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const tenantId = this.ctx.requireTenantId();
    return this.documents.get(
      tenantId,
      await this.branchScope.resolveCurrent(tenantId),
      id,
    );
  }

  @ApiOperation({
    summary: 'Short-lived link to the archived signed XML (`zatca.read`)',
  })
  @Get(':id/xml')
  @RequirePermissions(PERMISSION.ZATCA_READ)
  async xml(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.documents.xmlDownload(
      tenantId,
      await this.branchScope.resolveCurrent(tenantId),
      user.id,
      id,
    );
  }

  @ApiOperation({ summary: 'Send a stopped document again (`zatca.manage`)' })
  @Post(':id/resubmit')
  @HttpCode(200)
  @RequirePermissions(PERMISSION.ZATCA_MANAGE)
  async resubmit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    return this.documents.resubmit(
      tenantId,
      await this.branchScope.resolveCurrent(tenantId),
      user.id,
      id,
    );
  }
}
