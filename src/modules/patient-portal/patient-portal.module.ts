import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Patient } from '../../entities/Patients/Patient';
import { PatientCommunicationPreferences } from '../../entities/Patients/PatientCommunicationPreferences';
import { PatientConsentEvent } from '../../entities/Patients/PatientConsentEvent';
import { PatientDependent } from '../../entities/Patients/PatientDependent';
import { PatientFavorite } from '../../entities/Patients/PatientFavorite';
import { AttributionModule } from '../attribution/attribution.module';
import { CrmModule } from '../crm/crm.module';
import { PatientActionsModule } from '../patient-actions/patient-actions.module';
import { PatientAuthModule } from '../patient-auth/patient-auth.module';
import { PaymentsModule } from '../payments/payments.module';
import { PublicBookingModule } from '../public-booking/public-booking.module';
import { StorageModule } from '../storage/storage.module';
import { SubscriptionBillingModule } from '../subscription-billing/subscription-billing.module';
import { AccountController } from './account.controller';
import { AccountService } from './account.service';
import { DependentsController } from './dependents.controller';
import { DependentsService } from './dependents.service';
import { FavoritesController } from './favorites.controller';
import { FavoritesService } from './favorites.service';
import { PatientInvoicesController } from './patient-invoices.controller';
import { PatientInvoicesService } from './patient-invoices.service';
import { PreferencesController } from './preferences.controller';
import { PreferencesService } from './preferences.service';
import { PatientAppointmentsController } from './patient-appointments.controller';
import { PatientAppointmentsService } from './patient-appointments.service';
import { PatientBookingController } from './patient-booking.controller';
import { PatientBookingService } from './patient-booking.service';
import { PatientReviewsController } from './patient-reviews.controller';
import { PatientReviewsService } from './patient-reviews.service';
import { RebookService } from './rebook.service';

/**
 * Spec 022 — the signed-in patient's ZiyaraBooking features: the verified booking confirm (T041),
 * "my appointments" with cancel / reschedule / claim (T050, T051), and family members, who can be
 * booked for (T052); favourites, preferences and consent, invoices and the account itself (T053–T056).
 * The cancel and reschedule rules are the patient-action core shared with the
 * signed-link page (`PatientActionsModule`).
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      Patient,
      PatientDependent,
      PatientFavorite,
      PatientCommunicationPreferences,
      PatientConsentEvent,
      Appointment,
    ]),
    CrmModule,
    AttributionModule,
    PatientAuthModule,
    PublicBookingModule,
    PatientActionsModule,
    PaymentsModule,
    StorageModule,
    SubscriptionBillingModule,
  ],
  controllers: [
    PatientBookingController,
    PatientAppointmentsController,
    DependentsController,
    FavoritesController,
    PreferencesController,
    PatientInvoicesController,
    AccountController,
    PatientReviewsController,
  ],
  providers: [
    PatientBookingService,
    PatientAppointmentsService,
    DependentsService,
    FavoritesService,
    PreferencesService,
    PatientInvoicesService,
    AccountService,
    PatientReviewsService,
    RebookService,
  ],
})
export class PatientPortalModule {}
