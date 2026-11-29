import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { requireIdempotencyKey } from '../../../common/http/idempotency-key';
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
import { CommunicationService } from './communication.service';
import {
  ListCommunicationsQueryDto,
  RespondCommunicationDto,
} from './dto/communication.dto';

/**
 * Payer communications (spec 020, T151, T152; V2.7 §7.5). The inbox and reads need `nphies.read`; responding needs
 * `nphies.claims.submit`. The tenant comes from the session. The response is queued (202) and sent by the worker.
 */
@ApiTags('NPHIES communications')
@ApiBearerAuth('JWT-auth')
@Controller('nphies/communications')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
export class NphiesCommunicationController {
  constructor(
    private readonly communications: CommunicationService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({ summary: 'Payer requests inbox and sent responses' })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_READ)
  async list(@Query() query: ListCommunicationsQueryDto) {
    return this.communications.list(this.ctx.requireTenantId(), query);
  }

  @ApiOperation({ summary: 'One communication' })
  @Get(':id')
  @RequirePermissions(PERMISSION.NPHIES_READ)
  async get(@Param('id', ParseUUIDPipe) id: string) {
    return this.communications.get(this.ctx.requireTenantId(), id);
  }

  @ApiOperation({
    summary:
      'Respond to a payer request, or send a message about a claim or authorization',
    description:
      '**Requires `nphies.claims.submit`.** Idempotent per `Idempotency-Key` (required). Attachments pass the storage policy (type, content, size, malware scan) before anything is queued. The acknowledgement is transport receipt only and never changes an adjudication.',
  })
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.NPHIES_CLAIMS_SUBMIT)
  async respond(
    @Body() dto: RespondCommunicationDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const key = requireIdempotencyKey(idempotencyKey);
    const { communication } = await this.communications.respond(
      this.ctx.requireTenantId(),
      user.id,
      dto,
      key,
    );
    return communication;
  }
}
