import {
  Controller,
  Headers,
  HttpCode,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';

import { AppError, ErrorCode } from '../../../common/errors';
import { Public } from '../../auth/decorators/public.decorator';
import { ZatcaWebhookService } from './zatca-webhook.service';
import { testAwareLimit } from '../../../common/throttler/test-aware-limit';

/** The signature is the defence; this only bounds what an unsigned flood costs. */
const THROTTLE = {
  default: {
    limit: testAwareLimit(600),
    ttl: 60_000,
  },
};

/**
 * `@Public()`: called by the provider, authenticated by its signature over the raw body, with one
 * address and one secret per environment. A trailing slash is accepted.
 */
@ApiTags('E-invoicing webhooks')
@Controller('zatca/webhooks/wafeq')
export class ZatcaWebhookController {
  constructor(private readonly webhooks: ZatcaWebhookService) {}

  @ApiOperation({ summary: 'Receive a Wafeq ZATCA delivery (signed, public)' })
  @Public()
  @Throttle(THROTTLE)
  @Post(':environment')
  @HttpCode(200)
  async receive(
    @Param('environment') environment: string,
    @Headers('webhook-id') id: string | undefined,
    @Headers('webhook-timestamp') timestamp: string | undefined,
    @Headers('webhook-signature') signature: string | undefined,
    @Req() request: RawBodyRequest<Request>,
  ) {
    if (environment !== 'simulation' && environment !== 'production') {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Not found' });
    }
    await this.webhooks.receive(
      environment,
      { id, timestamp, signature },
      request.rawBody,
    );
    return { received: true };
  }
}
