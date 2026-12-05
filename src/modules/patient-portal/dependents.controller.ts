import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { PatientRoute } from '../auth/decorators/patient-route.decorator';
import { CurrentPatient } from '../patient-auth/decorators/current-patient.decorator';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { CreateDependentDto, UpdateDependentDto } from './dto/dependents.dto';
import { DependentsService } from './dependents.service';
import {
  PATIENT_PORTAL_CHANGE_THROTTLE,
  PATIENT_PORTAL_READ_THROTTLE,
} from './patient-portal.throttle';

/**
 * Spec 022 (T052) — `/patient/dependents`: the signed-in patient's family members
 * (contracts/patient-portal-api.md §Dependents). `@PatientRoute()` (the `zb_pat` session; CSRF on
 * writes). Every id is resolved against the caller's own dependants: anyone else's is a 404.
 * Document numbers go in, only a masked copy comes out.
 */
@ApiTags('Patient family members (ZiyaraBooking)')
@Controller('patient/dependents')
export class DependentsController {
  constructor(private readonly dependents: DependentsService) {}

  @ApiOperation({ summary: 'My family members' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_READ_THROTTLE)
  @Get()
  list(@CurrentPatient() me: PatientPrincipal) {
    return this.dependents.list(me);
  }

  @ApiOperation({ summary: 'One of my family members' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_READ_THROTTLE)
  @Get(':id')
  get(@CurrentPatient() me: PatientPrincipal, @Param('id') id: string) {
    return this.dependents.get(me, id);
  }

  @ApiOperation({ summary: 'Add a family member (up to 10)' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(
    @CurrentPatient() me: PatientPrincipal,
    @Body() dto: CreateDependentDto,
  ) {
    return this.dependents.create(me, dto);
  }

  @ApiOperation({ summary: 'Change a family member' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Patch(':id')
  update(
    @CurrentPatient() me: PatientPrincipal,
    @Param('id') id: string,
    @Body() dto: UpdateDependentDto,
  ) {
    return this.dependents.update(me, id, dto);
  }

  @ApiOperation({
    summary:
      'Remove a family member (clinic records already made for them are kept)',
  })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentPatient() me: PatientPrincipal,
    @Param('id') id: string,
  ): Promise<void> {
    await this.dependents.remove(me, id);
  }
}
