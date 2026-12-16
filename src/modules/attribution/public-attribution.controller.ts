import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { Public } from '../auth/decorators/public.decorator';
import { SkipCsrf } from '../auth/decorators/skip-csrf.decorator';
import { readGuestTokenCookie } from '../guest-chat/guest-token.util';
import {
  ATTRIBUTION_COOKIE,
  ATTRIBUTION_WINDOW_MS,
} from './attribution.constants';
import { AttributionService } from './attribution.service';
import { AttributionVisitDto } from './dto/attribution.dto';
import { testAwareLimit } from '../../common/throttler/test-aware-limit';

/** 30 a minute per client: a person follows a handful of links, a script follows thousands. */
export const ATTRIBUTION_VISIT_THROTTLE = {
  default: {
    limit: testAwareLimit(30),
    ttl: 60_000,
  },
};

/**
 * Spec 022 (T075, contracts/attribution.md) — the marketplace reports a landing from a tracking
 * link or utm tags. Public (no account needed), CSRF-exempt like the other anonymous booking
 * routes: the only effect is a counter and a signed, httpOnly, host-only cookie.
 */
@ApiTags('Public — Attribution')
@Controller('public/attribution')
export class PublicAttributionController {
  constructor(private readonly attribution: AttributionService) {}

  @ApiOperation({
    summary: 'Record a visit from a tracking link or utm tags',
    description:
      'Always 200: an unknown or inactive code only means no attribution. Returns the relative path to continue to.',
  })
  @Public()
  @SkipCsrf()
  @Throttle(ATTRIBUTION_VISIT_THROTTLE)
  @Post('visit')
  @HttpCode(HttpStatus.OK)
  async visit(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: AttributionVisitDto,
  ) {
    const out = await this.attribution.captureVisit(
      dto,
      readGuestTokenCookie(req),
    );
    if (out.cookie) {
      // Host-only (no `domain`), like the other ZiyaraBooking patient cookies.
      res.cookie(ATTRIBUTION_COOKIE, out.cookie, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/api/v1',
        maxAge: ATTRIBUTION_WINDOW_MS,
      });
    }
    return { redirectPath: out.redirectPath };
  }
}
