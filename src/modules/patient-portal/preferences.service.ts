import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, type EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import {
  PatientCommunicationPreferences,
  type PatientChannel,
} from '../../entities/Patients/PatientCommunicationPreferences';
import {
  PatientConsentEvent,
  type ConsentType,
} from '../../entities/Patients/PatientConsentEvent';
import { CustomerService } from '../crm/customer.service';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import type { UpdatePreferencesDto } from './dto/account.dto';

/**
 * The consent wordings the marketplace may show (header `X-Consent-Wording`). A change of wording is
 * a new version added here first, so every recorded consent names text that existed.
 */
export const CONSENT_WORDING_VERSIONS: readonly string[] = ['2026-12-v1'];
export const CONSENT_WORDING_HEADER = 'x-consent-wording';

export interface MarketingChoice {
  clinicSlug: string;
  clinicName: string;
  optedIn: boolean;
  /** The patient stopped this clinic's messages by reply; only the clinic's channel lifts that. */
  stoppedByReply: boolean;
}

export interface PreferencesView {
  appointmentReminders: boolean;
  serviceRecalls: boolean;
  channels: PatientChannel[];
  marketing: MarketingChoice[];
}

const DEFAULTS = {
  appointmentReminders: true,
  serviceRecalls: false,
  channels: ['whatsapp'] as PatientChannel[],
};

interface MarketingRow {
  tenant_id: string;
  customer_id: string;
  clinic_slug: string;
  clinic_name: string;
  marketing_opt_in: boolean;
  opted_out_at: Date | null;
}

/**
 * The clinics that hold the patient's OWN record (live SELF links): per-clinic marketing is about
 * the patient, not the family members they book for.
 */
const MARKETING_SQL = `
  SELECT l."tenantId" AS "tenant_id", c."id" AS "customer_id", t."slug" AS "clinic_slug",
         t."name" AS "clinic_name", c."marketing_opt_in", c."opted_out_at"
    FROM "patient_customer_links" l
    JOIN "customers" c ON c."id" = l."customerId" AND c."tenantId" = l."tenantId"
    JOIN "tenants" t ON t."id" = l."tenantId"
   WHERE l."patient_id" = $1 AND l."revoked_at" IS NULL AND l."relationship" = 'SELF'
   ORDER BY t."name" ASC, c."created_at" ASC`;

/**
 * Spec 022, task T054 — the patient's communication preferences and consent
 * (contracts/patient-portal-api.md §Preferences & consent, FR-P006).
 *
 * - Appointment reminders, service recalls and channels are the patient's own, across every clinic;
 *   the notification dispatcher reads them for every clinic record linked to the patient
 *   (`PatientPreferenceGate`).
 * - Marketing is per clinic and lives on the clinic's own record (`Customer.marketing_opt_in`),
 *   written through `CustomerService` so the clinic sees the same consent and audit as a staff change.
 * - Every change of a consent appends a `patient_consent_events` row naming the wording the patient
 *   saw (`X-Consent-Wording`, allow-listed). Saving the same value again records nothing.
 *
 * The whole surface is a 404 while `PATIENT_PORTAL_ENABLED` is off.
 */
@Injectable()
export class PreferencesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly customers: CustomerService,
    private readonly config: ConfigService,
  ) {}

  async get(me: PatientPrincipal): Promise<PreferencesView> {
    this.assertEnabled();
    return this.read(this.dataSource.manager, me.id);
  }

  async update(
    me: PatientPrincipal,
    dto: UpdatePreferencesDto,
    wordingVersion: string | undefined,
  ): Promise<PreferencesView> {
    this.assertEnabled();
    const wording = wordingVersion?.trim();
    if (!wording || !CONSENT_WORDING_VERSIONS.includes(wording)) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Unknown consent wording.',
        publicContext: { reason: 'CONSENT_WORDING_UNKNOWN' },
      });
    }

    return this.dataSource.transaction(async (em) => {
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `patient-preferences:${me.id}`,
      ]);
      const current = await this.read(em, me.id);
      const events: Array<{
        type: ConsentType;
        tenantId: string | null;
        granted: boolean;
      }> = [];

      const next = {
        appointmentReminders:
          dto.appointmentReminders ?? current.appointmentReminders,
        serviceRecalls: dto.serviceRecalls ?? current.serviceRecalls,
        channels: dto.channels ?? current.channels,
      };
      if (next.appointmentReminders !== current.appointmentReminders)
        events.push({
          type: 'APPOINTMENT_REMINDERS',
          tenantId: null,
          granted: next.appointmentReminders,
        });
      if (next.serviceRecalls !== current.serviceRecalls)
        events.push({
          type: 'SERVICE_RECALLS',
          tenantId: null,
          granted: next.serviceRecalls,
        });
      const channelsChanged =
        next.channels.join(',') !== current.channels.join(',');
      if (events.length > 0 || channelsChanged) {
        await em.getRepository(PatientCommunicationPreferences).save({
          patient_id: me.id,
          appointment_reminders: next.appointmentReminders,
          service_recalls: next.serviceRecalls,
          channels: next.channels,
        });
      }

      if (dto.marketing?.length) {
        const rows = (await em.query(MARKETING_SQL, [me.id])) as MarketingRow[];
        // Every choice is checked before any is written: the clinic records are not in this
        // transaction, so a refusal half-way would otherwise leave some clinics changed.
        const plan = dto.marketing.map((choice) => {
          const records = rows.filter(
            (r) => r.clinic_slug === choice.clinicSlug,
          );
          if (records.length === 0) {
            throw new AppError(ErrorCode.NOT_FOUND, {
              message: 'Clinic not found',
            });
          }
          if (choice.optedIn && records.some((r) => r.opted_out_at)) {
            throw new AppError(ErrorCode.CONFLICT, {
              message: 'You stopped messages from this clinic by reply.',
              publicContext: { reason: 'MARKETING_STOPPED' },
            });
          }
          return { choice, records };
        });
        for (const { choice, records } of plan) {
          let changed = false;
          for (const record of records) {
            changed =
              (await this.customers.setMarketingConsentFromPortal(
                record.tenant_id,
                record.customer_id,
                choice.optedIn,
              )) || changed;
          }
          if (changed)
            events.push({
              type: 'MARKETING',
              tenantId: records[0].tenant_id,
              granted: choice.optedIn,
            });
        }
      }

      if (events.length > 0) {
        await em.getRepository(PatientConsentEvent).insert(
          events.map((e) => ({
            patient_id: me.id,
            consent_type: e.type,
            tenantId: e.tenantId,
            granted: e.granted,
            source: 'PORTAL' as const,
            wording_version: wording,
          })),
        );
      }
      return this.read(em, me.id);
    });
  }

  private async read(
    em: EntityManager,
    patientId: string,
  ): Promise<PreferencesView> {
    const [prefs, rows] = await Promise.all([
      em
        .getRepository(PatientCommunicationPreferences)
        .findOne({ where: { patient_id: patientId } }),
      em.query(MARKETING_SQL, [patientId]) as Promise<MarketingRow[]>,
    ]);
    const marketing = new Map<string, MarketingChoice>();
    for (const r of rows) {
      const seen = marketing.get(r.clinic_slug);
      const optedIn = r.marketing_opt_in === true && !r.opted_out_at;
      const stoppedByReply = !!r.opted_out_at;
      // One answer per clinic even if it holds two records of the patient: opted in only if all are.
      marketing.set(r.clinic_slug, {
        clinicSlug: r.clinic_slug,
        clinicName: r.clinic_name,
        optedIn: seen ? seen.optedIn && optedIn : optedIn,
        stoppedByReply: seen
          ? seen.stoppedByReply || stoppedByReply
          : stoppedByReply,
      });
    }
    return {
      appointmentReminders:
        prefs?.appointment_reminders ?? DEFAULTS.appointmentReminders,
      serviceRecalls: prefs?.service_recalls ?? DEFAULTS.serviceRecalls,
      channels: prefs?.channels ?? DEFAULTS.channels,
      marketing: [...marketing.values()],
    };
  }

  private assertEnabled(): void {
    if (this.config.get<string>('PATIENT_PORTAL_ENABLED') !== 'true') {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Not found' });
    }
  }
}
