import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Put,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { PatientRoute } from '../auth/decorators/patient-route.decorator';
import { CurrentPatient } from '../patient-auth/decorators/current-patient.decorator';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { FavoriteTargetDto } from './dto/account.dto';
import { FavoritesService } from './favorites.service';
import {
  PATIENT_PORTAL_CHANGE_THROTTLE,
  PATIENT_PORTAL_READ_THROTTLE,
} from './patient-portal.throttle';

/**
 * Spec 022 (T053) — `/patient/favorites` (contracts/patient-portal-api.md §Favorites). Clinics and
 * doctors by public slug; only what the public pages currently offer is added or listed.
 */
@ApiTags('Patient favourites (ZiyaraBooking)')
@Controller('patient/favorites')
export class FavoritesController {
  constructor(private readonly favorites: FavoritesService) {}

  @ApiOperation({ summary: 'My favourite clinics and doctors' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_READ_THROTTLE)
  @Get()
  list(@CurrentPatient() me: PatientPrincipal) {
    return this.favorites.list(me);
  }

  @ApiOperation({ summary: 'Save a clinic or doctor (idempotent)' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Put()
  add(@CurrentPatient() me: PatientPrincipal, @Body() dto: FavoriteTargetDto) {
    return this.favorites.add(me, dto);
  }

  @ApiOperation({ summary: 'Remove a saved clinic or doctor' })
  @PatientRoute()
  @Throttle(PATIENT_PORTAL_CHANGE_THROTTLE)
  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentPatient() me: PatientPrincipal,
    @Body() dto: FavoriteTargetDto,
  ): Promise<void> {
    await this.favorites.remove(me, dto);
  }
}
