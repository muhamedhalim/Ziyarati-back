import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { ClaimType } from '../fhir/claim-types';
import { NPHIES_REASON, isUuid, nphiesError } from '../nphies.errors';
import { ClaimNetError, computeLines } from './claim-net';

type Json = Record<string, any>;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ITEMS = 100;

/**
 * Until the patient-share track opens (G-LXXXI, tasks T137-T139) no patient-share invoice exists for an insured visit, so
 * the amount COLLECTED from the patient that the claim carries is zero (V2.7 §3.5: "zero when none is recorded"). It is
 * never estimated and never read from a full-price visit invoice (decision PD-5-03, phase-5-evidence.md).
 */
export const PATIENT_SHARE_COLLECTED_BEFORE_G_LXXXI = 0;

export interface ClaimSnapshotItem {
  sequence: number;
  appointmentServiceId: string;
  serviceId: string;
  codeId: string;
  internalCode: string | null;
  quantity: number;
  unitPrice: number;
  factor: number;
  tax: number;
  net: number;
  serviceDate: string;
}

export interface ClaimSnapshotCareMember {
  practitionerIdentityId: string;
  licenceSystem: string;
  licenceValue: string;
}

export interface ClaimEmergencySnapshot {
  /** `YYYY-MM-DDTHH:mm[:ss]` plus a zone, as the caller gave them. */
  encounterStart: string;
  triageDate: string;
  emergencyServiceStart: string;
}

/** The frozen domain facts of a claim (data-model D3), built read-only from the appointment. */
export interface ClaimSnapshot {
  appointmentId: string;
  branchId: string;
  customerId: string;
  coverageId: string;
  payerId: string;
  claimType: ClaimType;
  currency: string;
  serviceDate: string;
  items: ClaimSnapshotItem[];
  diagnosisCodeIds: string[];
  careTeam: ClaimSnapshotCareMember[];
  preAuthRefs: string[];
  accident: { type: 'WPA' | 'MVA'; date: string } | null;
  emergency: ClaimEmergencySnapshot | null;
  totalNet: number;
}

export interface ClaimSnapshotRequest {
  appointmentId: string;
  claimType: ClaimType;
  coverageId: string;
  /** A subset of the appointment's services; every service when omitted. */
  appointmentServiceIds?: string[];
  diagnosisCodeIds?: string[];
  practitionerIdentityIds?: string[];
  preAuthRefs?: string[];
  accident?: { type: 'WPA' | 'MVA'; date: string } | null;
  emergency?: ClaimEmergencySnapshot | null;
}

const invalid = (message: string) =>
  nphiesError(ErrorCode.BAD_REQUEST, NPHIES_REASON.CLAIM_INVALID, message);

/**
 * The claim snapshot (spec 020, task T118; data-model D3; FIN-CHK013/005). It READS the appointment, its services and the
 * tenant's service-to-code mappings and returns plain data; nothing here writes. `persistDraft` copies that data into the
 * claim tables inside the caller's transaction, and the claim service freezes it together with the message
 * (`ClaimService.submit`): from then on the row and its lines are immutable (trigger `nphies_guard_snapshot*`), so a later
 * change to a price, a service or a mapping never changes a submitted claim.
 *
 * Every query is scoped by `"tenantId"`. A service with no mapping for the claim type (valid on the service date), or with
 * two, is refused: a code is never guessed.
 */
@Injectable()
export class ClaimSnapshotService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async build(
    tenantId: string,
    req: ClaimSnapshotRequest,
  ): Promise<ClaimSnapshot> {
    const [appointment] = isUuid(req.appointmentId)
      ? await this.dataSource.query(
          `SELECT id, "branchId", "customerId", "staffId", currency, status, to_char(start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS service_date
             FROM appointments WHERE id = $1 AND "tenantId" = $2`,
          [req.appointmentId, tenantId],
        )
      : [];
    if (!appointment) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.CLAIM_NOT_FOUND,
        'Appointment not found.',
      );
    }
    if (
      appointment.status === 'CANCELLED' ||
      appointment.status === 'NO_SHOW'
    ) {
      throw invalid('A cancelled or missed appointment cannot be claimed.');
    }
    const [coverage] = isUuid(req.coverageId)
      ? await this.dataSource.query(
          `SELECT id, customer_id, payer_id FROM insurance_coverages WHERE id = $1 AND "tenantId" = $2`,
          [req.coverageId, tenantId],
        )
      : [];
    if (!coverage || coverage.customer_id !== appointment.customerId) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.COVERAGE_NOT_FOUND,
        'Coverage not found.',
      );
    }

    const services: Json[] = await this.dataSource.query(
      `SELECT s.id, s."serviceId", s.price FROM appointment_services s
        WHERE s."appointmentId" = $1 AND s."tenantId" = $2 ORDER BY s.created_at, s.id`,
      [appointment.id, tenantId],
    );
    const wanted = req.appointmentServiceIds;
    if (wanted !== undefined) {
      if (!Array.isArray(wanted) || wanted.some((i) => !isUuid(i))) {
        throw invalid('A service reference is invalid.');
      }
      const known = new Set(services.map((s) => s.id as string));
      if (new Set(wanted).size !== wanted.length) {
        throw invalid('A service is listed once.');
      }
      if (wanted.some((i) => !known.has(i))) {
        throw nphiesError(
          ErrorCode.NOT_FOUND,
          NPHIES_REASON.CLAIM_NOT_FOUND,
          'A service does not belong to this appointment.',
        );
      }
    }
    const chosen = wanted
      ? services.filter((s) => wanted.includes(s.id))
      : services;
    if (chosen.length === 0) throw invalid('At least one service is required.');
    if (chosen.length > MAX_ITEMS) {
      throw invalid(`At most ${MAX_ITEMS} services are allowed.`);
    }

    const serviceDate: string = appointment.service_date;
    const items: ClaimSnapshotItem[] = [];
    for (const [idx, s] of chosen.entries()) {
      const maps: Json[] = await this.dataSource.query(
        `SELECT m.code_id, m.internal_code FROM nphies_code_mappings m
           JOIN nphies_codes c ON c.id = m.code_id AND c.is_active = true
          WHERE m."tenantId" = $1 AND m.service_id = $2 AND m.claim_type = $3
            AND (m.valid_from IS NULL OR m.valid_from <= $4::date)
            AND (m.valid_to IS NULL OR m.valid_to >= $4::date)`,
        [tenantId, s.serviceId, req.claimType, serviceDate],
      );
      if (maps.length !== 1) {
        throw invalid(
          maps.length === 0
            ? `Service ${idx + 1} has no NPHIES code mapping for this claim type.`
            : `Service ${idx + 1} has more than one NPHIES code mapping for this claim type.`,
        );
      }
      items.push({
        sequence: idx + 1,
        appointmentServiceId: s.id,
        serviceId: s.serviceId,
        codeId: maps[0].code_id,
        internalCode: maps[0].internal_code ?? null,
        quantity: 1,
        unitPrice: Number(s.price),
        // The appointment carries no tax and no factor: 0 and 1 (V2.7 §3.5 defaults).
        factor: 1,
        tax: 0,
        net: 0,
        serviceDate,
      });
    }
    let totalNet: number;
    try {
      const computed = computeLines(
        items.map((i) => ({
          sequence: i.sequence,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          factor: i.factor,
          tax: i.tax,
        })),
      );
      computed.lines.forEach((l, i) => (items[i].net = l.net));
      totalNet = computed.totalNet;
    } catch (e) {
      if (e instanceof ClaimNetError) throw invalid(e.message);
      throw e;
    }

    const diagnosisCodeIds = await this.codeIds(
      req.diagnosisCodeIds,
      'diagnosis',
    );
    const careTeam = await this.careTeam(tenantId, req.practitionerIdentityIds);
    if (req.accident) {
      if (!['WPA', 'MVA'].includes(req.accident.type)) {
        throw invalid('The accident type is WPA or MVA.');
      }
      if (
        !DATE_RE.test(req.accident.date) ||
        Number.isNaN(Date.parse(req.accident.date))
      ) {
        throw invalid('The accident date must be a real YYYY-MM-DD date.');
      }
    }

    return {
      appointmentId: appointment.id,
      branchId: appointment.branchId,
      customerId: appointment.customerId,
      coverageId: coverage.id,
      payerId: coverage.payer_id,
      claimType: req.claimType,
      currency: String(appointment.currency ?? 'SAR').toUpperCase(),
      serviceDate,
      items,
      diagnosisCodeIds,
      careTeam,
      preAuthRefs: [...new Set(req.preAuthRefs ?? [])],
      accident: req.accident ?? null,
      emergency: req.emergency ?? null,
      totalNet,
    };
  }

  /** Copies the snapshot into the claim tables, inside the caller's transaction, while the claim is DRAFT. */
  async persistItems(
    m: EntityManager,
    tenantId: string,
    claimId: string,
    snapshot: ClaimSnapshot,
    patientInvoiceIdentifier: string,
  ): Promise<void> {
    for (const i of snapshot.items) {
      await m.query(
        `INSERT INTO nphies_claim_items ("tenantId", claim_id, sequence, code_id, quantity, unit_price, factor, tax, net, currency,
            internal_code, patient_invoice_identifier, invoice_id, patient_share_collected, service_date, appointment_service_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL, $13, $14, $15)`,
        [
          tenantId,
          claimId,
          i.sequence,
          i.codeId,
          i.quantity,
          i.unitPrice,
          i.factor,
          i.tax,
          i.net,
          snapshot.currency,
          i.internalCode,
          patientInvoiceIdentifier,
          PATIENT_SHARE_COLLECTED_BEFORE_G_LXXXI,
          i.serviceDate,
          i.appointmentServiceId,
        ],
      );
    }
    for (const [idx, codeId] of snapshot.diagnosisCodeIds.entries()) {
      await m.query(
        `INSERT INTO nphies_claim_diagnoses ("tenantId", claim_id, sequence, code_id) VALUES ($1, $2, $3, $4)`,
        [tenantId, claimId, idx + 1, codeId],
      );
    }
  }

  /**
   * SHA-256 over the canonical frozen content of a claim (the claim columns that make the snapshot, its lines and its
   * diagnoses), read back from the database so that what is hashed is what is stored.
   */
  async hashOf(
    m: EntityManager,
    tenantId: string,
    claimId: string,
  ): Promise<string> {
    const [claim] = await m.query(
      `SELECT customer_id, coverage_id, payer_id, appointment_id, claim_type, identifier_system, identifier_value,
              episode_identifier, pre_auth_refs, related_claim_id, total_net::text AS total_net, currency, encounter, care_team,
              accident_type, accident_date::text AS accident_date
         FROM nphies_claims WHERE id = $1 AND "tenantId" = $2`,
      [claimId, tenantId],
    );
    const items = await m.query(
      `SELECT sequence, code_id, quantity::text AS quantity, unit_price::text AS unit_price, factor::text AS factor, tax::text AS tax,
              net::text AS net, patient_invoice_identifier, patient_share_collected::text AS share, service_date::text AS service_date,
              appointment_service_id
         FROM nphies_claim_items WHERE claim_id = $1 AND "tenantId" = $2 ORDER BY sequence`,
      [claimId, tenantId],
    );
    const diagnoses = await m.query(
      `SELECT sequence, code_id FROM nphies_claim_diagnoses WHERE claim_id = $1 AND "tenantId" = $2 ORDER BY sequence`,
      [claimId, tenantId],
    );
    return createHash('sha256')
      .update(JSON.stringify({ claim, items, diagnoses }))
      .digest('hex');
  }

  private async codeIds(
    ids: string[] | undefined,
    label: string,
  ): Promise<string[]> {
    const list = ids ?? [];
    if (!Array.isArray(list) || list.some((i) => !isUuid(i))) {
      throw invalid(`A ${label} code is invalid.`);
    }
    if (list.length > MAX_ITEMS) throw invalid(`Too many ${label} codes.`);
    if (list.length > 0) {
      const unique = [...new Set(list)];
      const rows = await this.dataSource.query(
        `SELECT id FROM nphies_codes WHERE id = ANY($1) AND is_active = true`,
        [unique],
      );
      if (rows.length !== unique.length) {
        throw invalid('A diagnosis code is unknown or no longer active.');
      }
    }
    return list;
  }

  private async careTeam(
    tenantId: string,
    ids: string[] | undefined,
  ): Promise<ClaimSnapshotCareMember[]> {
    const list = ids ?? [];
    if (!Array.isArray(list) || list.some((i) => !isUuid(i))) {
      throw invalid('A practitioner is invalid.');
    }
    if (list.length === 0) return [];
    const unique = [...new Set(list)];
    const rows: Json[] = await this.dataSource.query(
      `SELECT id, practitioner_licence_system, practitioner_licence_value FROM nphies_practitioner_identities
        WHERE "tenantId" = $1 AND id = ANY($2) AND practitioner_licence_value IS NOT NULL AND practitioner_licence_system IS NOT NULL`,
      [tenantId, unique],
    );
    if (rows.length !== unique.length) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.PRACTITIONER_NOT_FOUND,
        'A practitioner was not found or has no licence recorded.',
      );
    }
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    return list.map((id) => ({
      practitionerIdentityId: id,
      licenceSystem: byId.get(id)!.practitioner_licence_system,
      licenceValue: byId.get(id)!.practitioner_licence_value,
    }));
  }
}
