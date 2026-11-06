import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { PatientActionPurpose } from '../../entities/enums';
import { PatientActionLinkService } from '../patient-actions/patient-action-link.service';
import {
  appointmentAcceptsLinks,
  LINK_VARIABLE,
  LinkVariable,
  triggerSupportsLinks,
} from './notification-link-policy';

/** Why a message that needs a link cannot have one. */
export type LinkRefusal =
  | 'TRIGGER_UNSUPPORTED'
  | 'NO_APPOINTMENT'
  | 'NOT_RECIPIENTS_APPOINTMENT'
  | 'APPOINTMENT_NOT_ACTIONABLE'
  | 'ISSUE_FAILED';

export type MessageLinksResult =
  | { ok: true; variables: Record<string, string> }
  | { ok: false; refusal: LinkRefusal };

/**
 * Spec 014 (Clinic Platform Completion) — T032/T044/T054 (S1/S2/S3). Issues
 * the patient-action links (`cancelUrl` / `rescheduleUrl`) an outgoing
 * message carries.
 *
 * Called by the dispatcher at SEND time, for exactly the links the message's
 * template uses (messaging audit 2026-11-06). They used to be issued when the
 * message was SCHEDULED and stored on the row: a reminder sent weeks after the
 * booking then carried a link past its 7-day lifetime, a moved appointment kept
 * links that expired at the old start time, and every link was issued (and its
 * secret stored) even for messages that never used one or were never sent.
 */
@Injectable()
export class PatientActionLinkVariablesService {
  private readonly logger = new Logger(PatientActionLinkVariablesService.name);

  constructor(
    private readonly patientActionLinks: PatientActionLinkService,
    private readonly config: ConfigService,
    // Optional + last: only `issueForMessage` reads appointments.
    @Optional()
    @InjectRepository(Appointment)
    private readonly appointments?: Repository<Appointment>,
  ) {}

  /**
   * Issues, at SEND time, exactly the links one outgoing message needs.
   *
   * Refused (nothing issued) when the message's trigger cannot carry a link,
   * when the appointment is missing, belongs to a different patient than the
   * recipient, or can no longer be cancelled / moved. The caller must then not
   * send the message: a link that does not work is worse than none.
   */
  async issueForMessage(
    tenantId: string,
    input: {
      trigger: string | null;
      appointmentId?: string | null;
      recipientCustomerId: string;
      needed: ReadonlySet<LinkVariable>;
    },
  ): Promise<MessageLinksResult> {
    if (input.needed.size === 0) return { ok: true, variables: {} };
    if (!triggerSupportsLinks(input.trigger))
      return { ok: false, refusal: 'TRIGGER_UNSUPPORTED' };
    if (!input.appointmentId || !this.appointments)
      return { ok: false, refusal: 'NO_APPOINTMENT' };

    let appointment: Appointment | null;
    try {
      appointment = await this.appointments.findOne({
        where: { id: input.appointmentId, tenant: { id: tenantId } },
        relations: { customer: true },
        select: {
          id: true,
          status: true,
          start_at: true,
          customer: { id: true },
        },
      });
    } catch (err) {
      this.logger.error(
        `Could not load appointment ${input.appointmentId} for its links: ${(err as Error)?.message}`,
      );
      return { ok: false, refusal: 'ISSUE_FAILED' };
    }
    if (!appointment) return { ok: false, refusal: 'NO_APPOINTMENT' };
    // One patient's link must never reach another patient.
    if (appointment.customer?.id !== input.recipientCustomerId)
      return { ok: false, refusal: 'NOT_RECIPIENTS_APPOINTMENT' };
    if (!appointmentAcceptsLinks(appointment))
      return { ok: false, refusal: 'APPOINTMENT_NOT_ACTIONABLE' };

    const variables: Record<string, string> = {};
    for (const link of input.needed) {
      const purpose =
        link === LINK_VARIABLE.CANCEL
          ? PatientActionPurpose.CANCEL
          : PatientActionPurpose.RESCHEDULE;
      const issued = await this.buildOne(tenantId, appointment, purpose, link);
      if (!issued) return { ok: false, refusal: 'ISSUE_FAILED' };
      Object.assign(variables, issued);
    }
    return { ok: true, variables };
  }

  /** Base URL for links embedded in outbound messages (APP_URL, else first
   *  FRONTEND_ORIGIN) — same pattern as `AuthService.appUrl`. */
  appUrl(): string {
    return (
      this.config.get<string>('APP_URL') ??
      (this.config.get<string>('FRONTEND_ORIGIN') ?? 'http://localhost:3000')
        .split(',')[0]
        .trim()
    );
  }

  private async buildOne(
    tenantId: string,
    appointment: Appointment,
    purpose: PatientActionPurpose,
    variableName: string,
  ): Promise<Record<string, string> | undefined> {
    try {
      const secret = await this.patientActionLinks.issue(
        tenantId,
        appointment,
        purpose,
      );
      return {
        [variableName]: `${this.appUrl()}/appointment-action/${secret}`,
      };
    } catch (err) {
      this.logger.error(
        `Failed to issue a ${purpose} link for appointment ${appointment.id}: ${(err as Error)?.message}`,
      );
      return undefined;
    }
  }
}
