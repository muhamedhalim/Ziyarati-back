import {
  Controller,
  DefaultValuePipe,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { PERMISSION } from '../../rbac/rbac.constants';
import { AppError, ErrorCode } from '../../common/errors';
import { ContactLeadService } from './contact-lead.service';

/**
 * Platform view of the public Contact Us enquiries (CR-05). Gated by the platform support-ticket
 * permissions (the same ones that gate tickets), so it admits Platform Customer Service AND super
 * admin (wildcard) — the two audiences the new-enquiry notification goes to.
 */
@ApiTags('Platform Contact Leads')
@ApiBearerAuth('JWT-auth')
@Controller('platform/contact-leads')
@UseGuards(PermissionsGuard)
export class PlatformContactLeadsController {
  constructor(private readonly leads: ContactLeadService) {}

  @Get()
  @RequirePermissions(PERMISSION.PLATFORM_SUPPORT_TICKETS_READ)
  @ApiOperation({ summary: 'List website enquiries, newest first' })
  list(
    @Query('status') status?: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('limit', new DefaultValuePipe(25), ParseIntPipe) limit = 25,
  ) {
    if (status !== undefined && status !== 'new' && status !== 'handled') {
      throw new AppError(ErrorCode.BAD_REQUEST, { message: 'status must be "new" or "handled"' });
    }
    return this.leads.list({
      status: status as 'new' | 'handled' | undefined,
      page: Math.max(1, page),
      limit: Math.min(100, Math.max(1, limit)),
    });
  }

  @Post(':id/handled')
  @RequirePermissions(PERMISSION.PLATFORM_SUPPORT_TICKETS_TRIAGE)
  @ApiOperation({ summary: 'Mark an enquiry as handled' })
  async markHandled(@Param('id', ParseUUIDPipe) id: string) {
    if (!(await this.leads.markHandled(id))) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Enquiry not found' });
    }
    return { handled: true };
  }
}
