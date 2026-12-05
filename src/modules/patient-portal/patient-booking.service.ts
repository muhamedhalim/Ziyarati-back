import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { Patient } from '../../entities/Patients/Patient';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { PatientLinkingService } from '../patient-auth/patient-linking.service';
import {
  PublicBookingFlowService,
  type ConfirmedBooking,
  type GuestPrincipal,
} from '../public-booking/public-booking-flow.service';
import { CustomerService } from '../crm/customer.service';
import { DependentsService } from './dependents.service';
import type { PatientConfirmBookingDto } from './dto/patient-booking.dto';

export const PATIENT_BOOKING_EVENT = {
  CONFIRMED: 'patient.booking.confirmed',
  LINK_FAILED: 'patient.booking.link_failed',
} as const;

/** Where the guest booking selection lives (resolved by `PublicBookingSessionService`). */
export interface GuestBookingSession {
  conversationId: string;
  principal: GuestPrincipal;
}

/**
 * Spec 022 (T041, contract `public-booking-v2.md` §2) — a verified patient confirms the booking
 * they built in the step-by-step flow.
 *
 * The patient is the subject: name and the OTP-verified phone come from the account, never from
 * the request. Everything else (clinic, branch, services, doctor, time, price) comes from the
 * server-side selection, through the SAME `confirmForSubject` the anonymous route uses — same
 * eligibility (listing gate included), same customer resolution in the clinic, same
 * `AppointmentsService.create` (source `PUBLIC_AI`), same audit and payment-link rules.
 *
 * Afterwards the clinic record is linked to the account (`PORTAL_BOOKING`). That link is written
 * after the booking commits: if it fails, the booking still stands, the failure is logged, and the
 * patient's next sign-in links the record by phone (`linkByPhone`).
 *
 * T052 — booking for a family member (`subject.type = 'DEPENDENT'`): the dependant must be this
 * patient's own (else 404). The clinic record is the dependant's — found by their document or by
 * the household rule on the guardian's phone, else created then
 * (`CustomerService.findOrCreateDependentCustomer`) — so the dependant's data reaches a clinic only
 * when they are booked there. The `DEPENDENT` link is written before the appointment (see
 * `PatientLinkingService.linkDependentBooking`). The account's own name is not needed.
 */
@Injectable()
export class PatientBookingService {
  private readonly logger = new Logger(PatientBookingService.name);

  constructor(
    @InjectRepository(Patient)
    private readonly patients: Repository<Patient>,
    private readonly flow: PublicBookingFlowService,
    private readonly linking: PatientLinkingService,
    private readonly customers: CustomerService,
    private readonly dependents: DependentsService,
  ) {}

  async confirm(
    me: PatientPrincipal,
    session: GuestBookingSession,
    dto: PatientConfirmBookingDto,
  ): Promise<ConfirmedBooking> {
    const patient = await this.patients.findOne({
      where: { id: me.id, deleted_at: IsNull() },
    });
    if (!patient || patient.status !== 'ACTIVE' || !patient.phone_e164) {
      throw new AppError(ErrorCode.SESSION_REVOKED);
    }

    if (dto.subject.type === 'DEPENDENT') {
      return this.confirmForDependent(
        patient.id,
        patient.phone_e164,
        session,
        dto,
      );
    }

    const accountName = patient.full_name?.trim() || null;
    const fullName = accountName ?? dto.fullName?.trim();
    if (!fullName) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Your name is required to book.',
        publicContext: { reason: 'PATIENT_NAME_REQUIRED' },
      });
    }

    const { booking, tenantId, customerId } = await this.flow.confirmForSubject(
      session.principal.tenantId,
      session.conversationId,
      session.principal,
      {
        fullName,
        phone: patient.phone_e164,
        email: dto.email ?? patient.email ?? undefined,
        hasInsurance: dto.hasInsurance,
        notes: dto.notes,
      },
    );

    if (!accountName) {
      // Only fills an empty name — never overwrites one the patient set.
      await this.patients.update(
        { id: patient.id, full_name: IsNull() },
        { full_name: fullName },
      );
    }

    try {
      await this.linking.linkSelfBooking({
        patientId: patient.id,
        tenantId,
        customerId,
      });
    } catch (err) {
      this.logger.warn({
        event: PATIENT_BOOKING_EVENT.LINK_FAILED,
        message:
          'Booking created but the clinic record could not be linked; the next sign-in links it by phone',
        error: err instanceof Error ? err.name : 'unknown',
      });
    }

    this.logger.log({
      event: PATIENT_BOOKING_EVENT.CONFIRMED,
      message: 'Verified patient booked from the step-by-step flow',
    });
    return booking;
  }

  private async confirmForDependent(
    patientId: string,
    guardianPhone: string,
    session: GuestBookingSession,
    dto: PatientConfirmBookingDto,
  ): Promise<ConfirmedBooking> {
    const dependent = await this.dependents.bookable(
      patientId,
      dto.subject.dependentId ?? '',
    );
    const { booking } = await this.flow.confirmForSubject(
      session.principal.tenantId,
      session.conversationId,
      session.principal,
      {
        fullName: dependent.fullName,
        phone: guardianPhone,
        hasInsurance: dto.hasInsurance,
        notes: dto.notes,
      },
      async (tenantId) => {
        const customer = await this.customers.findOrCreateDependentCustomer(
          tenantId,
          dependent,
          guardianPhone,
        );
        await this.linking.linkDependentBooking({
          patientId,
          tenantId,
          customerId: customer.id,
          dependentId: dependent.id,
        });
        return customer;
      },
    );
    this.logger.log({
      event: PATIENT_BOOKING_EVENT.CONFIRMED,
      subject: 'DEPENDENT',
      message:
        'Verified patient booked for a family member from the step-by-step flow',
    });
    return booking;
  }
}
