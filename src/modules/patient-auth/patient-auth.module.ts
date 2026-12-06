import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Patient } from '../../entities/Patients/Patient';
import { PatientCustomerLink } from '../../entities/Patients/PatientCustomerLink';
import { PatientDependent } from '../../entities/Patients/PatientDependent';
import { PatientSession } from '../../entities/Patients/PatientSession';
import { PATIENT_ACCESS_GUARD } from '../auth/guards/patient-access.token';
import { SmsModule } from '../sms/sms.module';
import { PatientAccessGuard } from './guards/patient-auth.guard';
import { PatientController } from './patient.controller';
import { PatientAuthController } from './patient-auth.controller';
import { PatientAuthService } from './patient-auth.service';
import { PatientLinkingService } from './patient-linking.service';
import { PhoneChangeService } from './phone-change.service';
import { PatientOtpService } from './otp/patient-otp.service';
import { PatientCookieService } from './patient-cookie.service';
import { PatientTokenService } from './patient-token.service';

/**
 * Spec 022 — ZiyaraBooking patient identity: phone OTP, patient sessions and the patient access
 * guard. Independent of the staff `AuthModule` (own secrets, own cookies, own tables); the global
 * `JwtAuthGuard` reaches the access guard through the `PATIENT_ACCESS_GUARD` token.
 *
 * Routes: `/patient-auth/*` (sign-in, refresh, logout) and `/patient/me`, `/patient/account/*`
 * (T024–T026). All are 404 while PATIENT_OTP_ENABLED is off.
 */
@Module({
  imports: [
    ConfigModule,
    SmsModule,
    TypeOrmModule.forFeature([
      Patient,
      PatientSession,
      PatientDependent,
      PatientCustomerLink,
    ]),
    JwtModule.register({
      signOptions: { algorithm: 'HS256' },
      verifyOptions: { algorithms: ['HS256'] },
    }),
  ],
  controllers: [PatientAuthController, PatientController],
  providers: [
    PatientOtpService,
    PatientAuthService,
    PatientLinkingService,
    PhoneChangeService,
    PatientTokenService,
    PatientCookieService,
    PatientAccessGuard,
    { provide: PATIENT_ACCESS_GUARD, useExisting: PatientAccessGuard },
  ],
  exports: [
    PATIENT_ACCESS_GUARD,
    // Spec 022 (T056): the account page returns the same profile view as `/patient/me`.
    PatientAuthService,
    PatientOtpService,
    PatientTokenService,
    PatientCookieService,
    PatientLinkingService,
  ],
})
export class PatientAuthModule {}
