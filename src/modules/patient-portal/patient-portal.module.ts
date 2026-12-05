import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Patient } from '../../entities/Patients/Patient';
import { PatientDependent } from '../../entities/Patients/PatientDependent';
import { CrmModule } from '../crm/crm.module';
import { PatientActionsModule } from '../patient-actions/patient-actions.module';
import { PatientAuthModule } from '../patient-auth/patient-auth.module';
import { PaymentsModule } from '../payments/payments.module';
import { PublicBookingModule } from '../public-booking/public-booking.module';
import { DependentsController } from './dependents.controller';
import { DependentsService } from './dependents.service';
import { PatientAppointmentsController } from './patient-appointments.controller';
import { PatientAppointmentsService } from './patient-appointments.service';
import { PatientBookingController } from './patient-booking.controller';
import { PatientBookingService } from './patient-booking.service';

/**
 * Spec 022 — the signed-in patient's ZiyaraBooking features: the verified booking confirm (T041),
 * "my appointments" with cancel / reschedule / claim (T050, T051), and family members, who can be
 * booked for (T052). The cancel and reschedule rules are the patient-action core shared with the
 * signed-link page (`PatientActionsModule`).
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Patient, PatientDependent, Appointment]),
    CrmModule,
    PatientAuthModule,
    PublicBookingModule,
    PatientActionsModule,
    PaymentsModule,
  ],
  controllers: [
    PatientBookingController,
    PatientAppointmentsController,
    DependentsController,
  ],
  providers: [
    PatientBookingService,
    PatientAppointmentsService,
    DependentsService,
  ],
})
export class PatientPortalModule {}
