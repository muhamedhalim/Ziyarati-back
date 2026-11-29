import {
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ActiveTenantGuard } from '../../../core/tenant-context/active-tenant.guard';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RequireActiveSubscription } from '../../subscription-billing/decorators/require-active-subscription.decorator';
import { RequireFeature } from '../../subscription-billing/decorators/require-feature.decorator';
import { FeatureKey } from '../../subscription-billing/feature-registry';
import { NPHIES_REASON, nphiesError } from '../nphies.errors';
import { ErrorCode } from '../../../common/errors';
import { NphiesLedgerService } from './nphies-ledger.service';

export const NPHIES_EVIDENCE_AUDIT = {
  READ: 'nphies.evidence.read',
} as const;

/**
 * The raw request and response of one message (spec 020, T168; SEC-CHK021/029; R-15, XCII).
 *
 * The one place that returns decrypted FHIR, so it is held by `nphies.evidence.read` alone, is AUDITED (who read which
 * message, never the content), and is never cached: the response is `Cache-Control: no-store` and the route does NOT
 * use `private-cache.decorator`. The message is looked up with the tenant id from the context, so another clinic's
 * message is a 404. The bytes are decrypted in memory for this response only and are never logged.
 */
@ApiTags('NPHIES evidence')
@ApiBearerAuth('JWT-auth')
@Controller('nphies/messages')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
export class NphiesEvidenceController {
  constructor(
    private readonly ledger: NphiesLedgerService,
    private readonly audit: ActivityAuditService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Read the raw request and response of a message (audited)',
    description:
      '**Requires `nphies.evidence.read`.** Returns the stored request and response text. Every read is audited. Never cached.',
  })
  @Get(':id/evidence')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(PERMISSION.NPHIES_EVIDENCE_READ)
  async read(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tenantId = this.ctx.requireTenantId();
    const message = await this.ledger.get(tenantId, id);
    if (!message) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.MESSAGE_NOT_FOUND,
        'Message not found.',
      );
    }
    const request = await this.ledger.loadRequestBytes(tenantId, id);
    const response = await this.ledger.loadResponseBytes(tenantId, id);
    await this.audit.record({
      tenantId,
      action: NPHIES_EVIDENCE_AUDIT.READ,
      entityType: 'NphiesMessage',
      entityId: id,
      actorUserId: user.id,
      branchId: null,
      // ids and a flag only, never the content
      after: { hasResponse: response !== null },
    });
    return {
      messageId: id,
      request: request.toString('utf8'),
      response: response ? response.toString('utf8') : null,
    };
  }
}
