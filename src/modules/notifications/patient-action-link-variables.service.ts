import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { PatientActionPurpose } from '../../entities/enums';
import { DEFAULT_MARKETPLACE_URL } from '../attribution/attribution.constants';
import { PatientActionLinkService } from '../patient-actions/patient-action-link.service';
import { reviewWindowState } from '../patient-portal/patient-reviews.service';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { FeatureKey } from '../subscription-billing/feature-registry';
import {
  appointmentAcceptsLinks,
  LINK_VARIABLE,
  LinkVariable,
  triggerSupportsLink,
} from './notification-link-policy';

/** Why a message that needs a link cannot have one. */
export type LinkRefusal =
  | 'TRIGGER_UNSUPPORTED'
  | 'NO_APPOINTMENT'
  | 'NOT_RECIPIENTS_APPOINTMENT'
  | 'APPOINTMENT_NOT_ACTIONABLE'
  /** Spec 022 (T064): the visit cannot be reviewed (see `reviewRefusal`). */
  | 'REVIEW_NOT_ELIGIBLE'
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
    // Optional: only a review link needs the clinic's REVIEWS entitlement.
    // Absent → a review link is refused (fail closed), never issued unchecked.
    @Optional()
    private readonly access?: AccessControlService,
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
    for (const link of input.needed) {
      if (!triggerSupportsLink(input.trigger, link))
        return { ok: false, refusal: 'TRIGGER_UNSUPPORTED' };
    }
    if (!input.appointmentId || !this.appointments)
      return { ok: false, refusal: 'NO_APPOINTMENT' };

    const wantsReview = input.needed.has(LINK_VARIABLE.REVIEW);
    const wantsAction = [...input.needed].some(
      (l) => l !== LINK_VARIABLE.REVIEW,
    );

    let appointment: Appointment | null;
    try {
      appointment = await this.appointments.findOne({
        where: { id: input.appointmentId, tenant: { id: tenantId } },
        relations: { customer: true },
        select: {
          id: true,
          status: true,
          start_at: true,
          end_at: true,
          completed_at: true,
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
    if (wantsAction && !appointmentAcceptsLinks(appointment))
      return { ok: false, refusal: 'APPOINTMENT_NOT_ACTIONABLE' };
    if (wantsReview) {
      const refusal = await this.reviewRefusal(tenantId, appointment);
      if (refusal) return { ok: false, refusal };
    }

    const variables: Record<string, string> = {};
    for (const link of input.needed) {
      const issued =
        link === LINK_VARIABLE.REVIEW
          ? await this.buildReview(tenantId, appointment)
          : await this.buildOne(
              tenantId,
              appointment,
              link === LINK_VARIABLE.CANCEL
                ? PatientActionPurpose.CANCEL
                : PatientActionPurpose.RESCHEDULE,
              link,
            );
      if (!issued) return { ok: false, refusal: 'ISSUE_FAILED' };
      Object.assign(variables, issued);
    }
    return { ok: true, variables };
  }

  /**
   * Spec 022 (T064) — a review link is only issued when the patient could
   * actually use it (contracts/reviews.md rules 1–3): the visit is COMPLETED
   * and inside the 90-day window, it has no review yet (one per appointment,
   * any status — the database unique on `appointment_id` covers withdrawn and
   * deleted rows too), the clinic's plan includes reviews, and the patient
   * sign-in the review page needs is switched on. The link itself authorises
   * nothing; `POST /patient/appointments/:id/review` re-checks every rule
   * against the signed-in patient's own links.
   */
  private async reviewRefusal(
    tenantId: string,
    appointment: Appointment,
  ): Promise<LinkRefusal | null> {
    if (
      this.config.get<string>('PATIENT_OTP_ENABLED') !== 'true' ||
      this.config.get<string>('PATIENT_PORTAL_ENABLED') !== 'true'
    )
      return 'REVIEW_NOT_ELIGIBLE';
    if (
      reviewWindowState({
        status: appointment.status,
        completed_at: appointment.completed_at,
        end_at: appointment.end_at,
      }) !== null
    )
      return 'REVIEW_NOT_ELIGIBLE';
    if (!this.access) return 'REVIEW_NOT_ELIGIBLE';
    try {
      const existing: unknown[] = await this.appointments!.manager.query(
        `SELECT 1 FROM "customer_reviews" WHERE "appointment_id" = $1 AND "tenantId" = $2 LIMIT 1`,
        [appointment.id, tenantId],
      );
      if (existing.length > 0) return 'REVIEW_NOT_ELIGIBLE';
      const decision = await this.access.resolve(tenantId, FeatureKey.REVIEWS);
      if (!decision.allowed) return 'REVIEW_NOT_ELIGIBLE';
    } catch (err) {
      this.logger.error(
        `Could not check review eligibility for appointment ${appointment.id}: ${(err as Error)?.message}`,
      );
      return 'ISSUE_FAILED';
    }
    return null;
  }

  /** Base URL of the ZiyaraBooking marketplace (same setting as tracking links). */
  marketplaceUrl(): string {
    return (
      this.config.get<string>('MARKETPLACE_PUBLIC_URL') ||
      DEFAULT_MARKETPLACE_URL
    ).replace(/\/+$/, '');
  }

  private async buildReview(
    tenantId: string,
    appointment: Appointment,
  ): Promise<Record<string, string> | undefined> {
    try {
      const secret = await this.patientActionLinks.issueReview(
        tenantId,
        appointment,
      );
      // Opaque secret only: no name, phone, appointment id or clinic in the URL.
      return {
        [LINK_VARIABLE.REVIEW]: `${this.marketplaceUrl()}/review/${secret}`,
      };
    } catch (err) {
      this.logger.error(
        `Failed to issue a REVIEW link for appointment ${appointment.id}: ${(err as Error)?.message}`,
      );
      return undefined;
    }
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
