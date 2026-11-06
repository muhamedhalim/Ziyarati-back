import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
} from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags, ApiHeader } from '@nestjs/swagger';

import { ApiKeyProtected } from '../platform/decorators/api-key-protected.decorator';
import { INTEGRATION_SCOPE } from '../platform/integration-scopes.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { IntegrationWriteService } from '../integration-platform/write/integration-write.service';
import { INTEGRATION_RESOURCE } from '../integration-platform/integration-platform.constants';
import { UpsertRecordDto } from '../integration-platform/dto/upsert-record.dto';
import { RequireFeature } from '../subscription-billing/decorators/require-feature.decorator';
<<<<<<< HEAD
=======
import { ApiIntegrationWriteErrors } from './integration-api-docs';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
import { FeatureKey } from '../subscription-billing/feature-registry';

/**
 * External (M2M) customer WRITE/upsert. Requires the `integration.customers.write`
 * scope. Idempotent per (connection, external id); retry-safe via the optional
 * `Idempotency-Key` header. Protected fields (tenant/ids/whatsapp/payment/audit)
 * are rejected — see the source-of-truth engine.
 */
@ApiTags('Integration API')
@ApiSecurity('ApiKey-auth')
@RequireFeature(FeatureKey.INTEGRATIONS)
<<<<<<< HEAD
=======
@ApiIntegrationWriteErrors()
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
@Controller('integrations/customers')
export class IntegrationWriteCustomersController {
  constructor(
    private readonly writes: IntegrationWriteService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary: 'Upsert a customer',
    description:
      'Requires scope `integration.customers.write`. Idempotent per (connection, externalId).',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
<<<<<<< HEAD
    description: 'Retry-safe write key (unique per tenant).',
=======
    description: 'Retry-safe write key (unique per clinic, 1-255 printable ASCII characters, honoured for 24 hours).',
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  })
  @ApiKeyProtected(INTEGRATION_SCOPE.CUSTOMERS_WRITE)
  @Post('upsert')
  @HttpCode(HttpStatus.OK)
  async upsert(
    @Body() dto: UpsertRecordDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Ip() ip: string,
  ) {
    const res = await this.writes.upsertViaApi(
      this.ctx.requireTenantId(),
      INTEGRATION_RESOURCE.CUSTOMER,
      dto.connectionId,
      dto.externalId,
      dto.data,
      idempotencyKey,
      { ip },
    );
    return res.body;
  }
}
