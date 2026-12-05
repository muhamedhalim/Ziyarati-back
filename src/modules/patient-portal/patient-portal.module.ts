import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Patient } from '../../entities/Patients/Patient';
import { PatientActionsModule } from '../patient-actions/patient-actions.module';
import { PatientAuthModule } from '../patient-auth/patient-auth.module';
import { PaymentsModule } from '../payments/payments.module';
import { PublicBookingModule } from '../public-booking/public-booking.module';
import { PatientAppointmentsController } from './patient-appointments.controller';
import { PatientAppointmentsService } from './patient-appointments.service';
import { PatientBookingController } from './patient-booking.controller';
import { PatientBookingService } from './patient-booking.service';

/**
 * Spec 022 — the signed-in patient's ZiyaraBooking features: the verified booking confirm (T041)
 * and "my appointments" with cancel / reschedule / claim (T050, T051). The cancel and reschedule
 * rules are the patient-action core shared with the signed-link page (`PatientActionsModule`).
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Patient, Appointment]),
    PatientAuthModule,
    PublicBookingModule,
    PatientActionsModule,
    PaymentsModule,
  ],
  controllers: [PatientBookingController, PatientAppointmentsController],
  providers: [PatientBookingService, PatientAppointmentsService],
})
export class PatientPortalModule {}
