import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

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
import { ManualPollDto, StalledNoteDto } from './dto/poll.dto';
import { PollService } from './poll.service';
import { StalledResolutionService } from './stalled-resolution.service';

/**
 * Manual "check now" (spec 020, T144; V2.7 §6.3.6). Needs `nphies.claims.submit`; rate limited per clinic (429 beyond
 * MANUAL_POLL_LIMIT runs in MANUAL_POLL_WINDOW_MINUTES, planning values). It only QUEUES a poll run (202): the worker holds
 * the per-profile lock, sends the poll Task and dispatches what comes back. The tenant comes from the session.
 */
@ApiTags('NPHIES poll')
@ApiBearerAuth('JWT-auth')
@Controller('nphies/poll')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
export class NphiesPollController {
  constructor(
    private readonly polls: PollService,
    private readonly ctx: TenantContextService,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  @ApiOperation({
    summary: 'Check NPHIES for waiting messages now',
    description:
      '**Requires `nphies.claims.submit`.** Queues one poll run per provider profile. Rate limited per clinic (429).',
  })
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.NPHIES_CLAIMS_SUBMIT)
  async checkNow(@Body() dto: ManualPollDto) {
    const tenantId = this.ctx.requireTenantId();
    const profiles: Array<{ id: string }> = dto.providerProfileId
      ? [{ id: dto.providerProfileId }]
      : await this.dataSource.query(
          `SELECT id FROM nphies_provider_profiles WHERE "tenantId" = $1 AND status = 'ACTIVE'`,
          [tenantId],
        );
    let queued = 0;
    for (const p of profiles) {
      const r = await this.polls.enqueueManual(tenantId, p.id);
      if (r.queued) queued += 1;
    }
    return { queued };
  }
}

/**
 * STALLED items (spec 020, T150; R-32). Reads and actions need `nphies.settings.manage`. The only ways out of STALLED are a
 * status check (`POST /nphies/claims/:id/status-check`) and a focused poll; a note is an audit entry and changes nothing.
 */
@ApiTags('NPHIES stalled')
@ApiBearerAuth('JWT-auth')
@Controller('nphies/stalled')
@UseGuards(PermissionsGuard, ActiveTenantGuard)
@RequireActiveSubscription()
@RequireFeature(FeatureKey.NPHIES)
export class NphiesStalledController {
  constructor(
    private readonly stalled: StalledResolutionService,
    private readonly ctx: TenantContextService,
  ) {}

  @ApiOperation({
    summary:
      'Claims and authorizations whose message is STALLED, with age and attempts',
  })
  @Get()
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async list() {
    return this.stalled.list(this.ctx.requireTenantId());
  }

  @ApiOperation({
    summary: 'Queue a focused poll for a STALLED claim or authorization',
  })
  @Post(':aboutType/:id/focused-poll')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async focusedPoll(
    @Param('aboutType') aboutType: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stalled.focusedPoll(
      this.ctx.requireTenantId(),
      user.id,
      this.type(aboutType),
      id,
    );
  }

  @ApiOperation({
    summary: 'Record an operator note on a STALLED item',
    description:
      'Audited only. A note never sets an outcome and never changes a state.',
  })
  @Post(':aboutType/:id/note')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(PERMISSION.NPHIES_SETTINGS_MANAGE)
  async note(
    @Param('aboutType') aboutType: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StalledNoteDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    await this.stalled.addNote(
      this.ctx.requireTenantId(),
      user.id,
      this.type(aboutType),
      id,
      dto.note,
    );
  }

  private type(raw: string): 'CLAIM' | 'AUTHORIZATION' {
    return raw.toUpperCase() === 'AUTHORIZATION' ? 'AUTHORIZATION' : 'CLAIM';
  }
}
