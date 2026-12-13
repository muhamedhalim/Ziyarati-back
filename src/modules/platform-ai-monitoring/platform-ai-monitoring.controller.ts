import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import { AiMonitoringService } from './ai-monitoring.service';
import { AiReconciliationQueryDto } from './dto/ai-reconciliation-query.dto';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ROLE } from '../../rbac/rbac.constants';

/**
 * Platform AI monitoring — super-admin only (Feature 10). Read-only cross-tenant
 * snapshot of AI requests, tokens, cost, conversations, handover and queue depth,
 * aggregated over the existing AI stores. No duplicated calculations.
 */
@ApiTags('Platform AI Monitoring')
@ApiBearerAuth('JWT-auth')
@Controller('platform/ai-monitoring')
@UseGuards(RolesGuard)
@Roles(ROLE.SUPER_ADMIN)
export class PlatformAiMonitoringController {
  constructor(private readonly monitoring: AiMonitoringService) {}

  @ApiOperation({
    summary: 'Platform-wide AI monitoring snapshot (super-admin)',
    description:
      'Requests, tokens (prompt/cached/completion/embedding) and cost from the AI usage ledger (ai_cost_entries), split by who pays (`attribution`: clinic plans vs the platform-paid booking assistant and internal tools), booking-assistant usage per chosen clinic, conversations, handover rate, AI queue depth, provider config, and top clinics by their own (clinic-paid) tokens/cost. Metrics with no schema support are listed under `notTracked`.',
  })
  @ApiOkResponse({ description: 'AI monitoring snapshot.' })
  @Get('overview')
  overview() {
    return this.monitoring.overview();
  }

  @ApiOperation({
    summary: 'Ledger vs provider dashboard reconciliation (super-admin)',
    description:
      'The AI usage ledger cut the way the provider dashboard cuts it: a UTC window, per provider/model/request kind/cost owner and per UTC day, with input (cached included), cached, output and embedding tokens kept apart, estimated and retry-uncertain rows listed separately. With `compareProvider=true` it also reads the provider\u2019s own usage report (read-only Usage API, needs OPENAI_ADMIN_KEY; runs no model, not billed) and compares line by line, with an explanation for each remaining gap. Also lists clinics whose plan meter differs from their clinic-paid ledger tokens for the current plan month. Read-only; no content, no keys.',
  })
  @ApiOkResponse({ description: 'Reconciliation report.' })
  @Get('reconciliation')
  reconciliation(@Query() query: AiReconciliationQueryDto) {
    return this.monitoring.reconciliation(query.from, query.to, {
      compareProvider: query.compareProvider === true,
    });
  }

  @ApiOperation({
    summary: 'Which AI model is actually in effect (super-admin)',
    description:
      'The saved `ai.default_model` and whether it is an override or the code default, routing flags, how many agents follow the default versus pin their own model, and the last model observed in use. Read-only; never returns keys, message content or tenant identity.',
  })
  @ApiOkResponse({ description: 'Model runtime status.' })
  @Get('model-runtime')
  modelRuntime() {
    return this.monitoring.modelRuntime();
  }
}
