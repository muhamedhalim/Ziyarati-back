import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository, type EntityManager } from 'typeorm';

import { FieldEncryptionService } from '../../common/crypto/field-encryption.service';
import { AppError, ErrorCode } from '../../common/errors';
import {
  resolveIdentityDocument,
  type IdentityDocumentType,
} from '../../common/validators/identity-document';
import {
  PatientDependent,
  type DependentRelationship,
} from '../../entities/Patients/PatientDependent';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import type {
  CreateDependentDto,
  UpdateDependentDto,
} from './dto/dependents.dto';

/** FR-F006. */
export const MAX_DEPENDENTS = 10;

export const DEPENDENT_EVENT = {
  CREATED: 'patient.dependent.created',
  UPDATED: 'patient.dependent.updated',
  DELETED: 'patient.dependent.deleted',
} as const;

/** Derived from the document type, never stored (data-model.md §4). */
export type Residency = 'CITIZEN' | 'RESIDENT' | 'VISITOR';
export const RESIDENCY: Readonly<Record<IdentityDocumentType, Residency>> = {
  NATIONAL_ID: 'CITIZEN',
  IQAMA: 'RESIDENT',
  PASSPORT: 'VISITOR',
};

export interface DependentView {
  id: string;
  fullName: string;
  dateOfBirth: string | null;
  gender: string | null;
  relationship: DependentRelationship;
  nationalityCode: string | null;
  documentType: IdentityDocumentType | null;
  /** `******1234` — the number itself is never returned. */
  documentMasked: string | null;
  residency: Residency | null;
}

/** What the booking path needs to open a clinic record for the dependant (decrypted, server-side only). */
export interface BookableDependent {
  id: string;
  fullName: string;
  dateOfBirth: string | null;
  gender: string | null;
  nationalityCode: string | null;
  nationalId: string | null;
  nationalIdType: IdentityDocumentType | null;
}

/**
 * Spec 022, task T052 — the patient's family members (contracts/patient-portal-api.md
 * §Dependents, FR-F001–F006).
 *
 * Patient-side data with no tenant: nothing here reaches a clinic. A dependant becomes a clinic
 * `customers` row only when the patient books for them there (`PatientBookingService`).
 *
 * - Only the owner can read, change or book for a dependant; anything else is the same 404.
 * - The document number is validated with the shared identity-document rules, encrypted at rest
 *   by the field cipher, and only ever returned masked. A Saudi national uses a National ID, and a
 *   National ID belongs to a Saudi national.
 * - At most {@link MAX_DEPENDENTS} live dependants; adding one is serialised per patient so two
 *   parallel requests cannot pass the cap together. The same document twice is refused.
 * - Removal is a soft delete: clinic records already made for the dependant are untouched, and
 *   the dependant can no longer be booked for.
 *
 * The whole surface is a 404 while `PATIENT_PORTAL_ENABLED` is off.
 */
@Injectable()
export class DependentsService {
  private readonly logger = new Logger(DependentsService.name);

  constructor(
    @InjectRepository(PatientDependent)
    private readonly dependents: Repository<PatientDependent>,
    private readonly config: ConfigService,
    @Optional() private readonly fieldCrypto?: FieldEncryptionService,
  ) {}

  async list(me: PatientPrincipal): Promise<DependentView[]> {
    this.assertEnabled();
    const rows = await this.dependents.find({
      where: { patient_id: me.id, deleted_at: IsNull() },
      order: { created_at: 'ASC' },
    });
    return rows.map(toView);
  }

  async get(me: PatientPrincipal, id: string): Promise<DependentView> {
    this.assertEnabled();
    return toView(await this.owned(this.dependents, me.id, id));
  }

  async create(
    me: PatientPrincipal,
    dto: CreateDependentDto,
  ): Promise<DependentView> {
    this.assertEnabled();
    const document = resolveDocument(
      { number: null, type: null },
      { number: dto.documentNumber, type: dto.documentType },
    );
    assertNationalityMatchesDocument(dto.nationalityCode, document.type);

    const saved = await this.dependents.manager.transaction(async (em) => {
      await this.lockPatient(em, me.id);
      const repo = em.getRepository(PatientDependent);
      const live = await repo.find({
        where: { patient_id: me.id, deleted_at: IsNull() },
      });
      if (live.length >= MAX_DEPENDENTS) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: `You can add up to ${MAX_DEPENDENTS} family members.`,
          publicContext: { reason: 'DEPENDENT_LIMIT', max: MAX_DEPENDENTS },
        });
      }
      assertNoDuplicateDocument(live, document.number);
      return repo.save(
        repo.create({
          patient_id: me.id,
          full_name: dto.fullName,
          date_of_birth: dto.dateOfBirth,
          gender: dto.gender,
          relationship: dto.relationship,
          nationality_code: dto.nationalityCode,
          national_id: document.number,
          national_id_type: document.type,
          national_id_bidx: this.blindIndex(me.id, document.number),
        }),
      );
    });
    this.logger.log({
      event: DEPENDENT_EVENT.CREATED,
      message: 'Patient added a family member',
    });
    return toView(saved);
  }

  async update(
    me: PatientPrincipal,
    id: string,
    dto: UpdateDependentDto,
  ): Promise<DependentView> {
    this.assertEnabled();
    const saved = await this.dependents.manager.transaction(async (em) => {
      await this.lockPatient(em, me.id);
      const repo = em.getRepository(PatientDependent);
      const row = await this.owned(repo, me.id, id);

      const document = resolveDocument(
        {
          number: row.national_id ?? null,
          type: (row.national_id_type as IdentityDocumentType | null) ?? null,
        },
        { number: dto.documentNumber, type: dto.documentType },
      );
      const nationality = dto.nationalityCode ?? row.nationality_code ?? null;
      assertNationalityMatchesDocument(nationality, document.type);
      if (document.number !== (row.national_id ?? null)) {
        const others = await repo.find({
          where: { patient_id: me.id, deleted_at: IsNull() },
        });
        assertNoDuplicateDocument(
          others.filter((d) => d.id !== row.id),
          document.number,
        );
      }

      if (dto.fullName !== undefined) row.full_name = dto.fullName;
      if (dto.dateOfBirth !== undefined) row.date_of_birth = dto.dateOfBirth;
      if (dto.gender !== undefined) row.gender = dto.gender;
      if (dto.relationship !== undefined) row.relationship = dto.relationship;
      row.nationality_code = nationality;
      row.national_id = document.number;
      row.national_id_type = document.type;
      row.national_id_bidx = this.blindIndex(me.id, document.number);
      return repo.save(row);
    });
    this.logger.log({
      event: DEPENDENT_EVENT.UPDATED,
      message: 'Patient updated a family member',
    });
    return toView(saved);
  }

  /** Soft delete. Clinic records already opened for this dependant stay with their clinics. */
  async remove(me: PatientPrincipal, id: string): Promise<void> {
    this.assertEnabled();
    const row = await this.owned(this.dependents, me.id, id);
    await this.dependents.softDelete({ id: row.id, patient_id: me.id });
    this.logger.log({
      event: DEPENDENT_EVENT.DELETED,
      message: 'Patient removed a family member',
    });
  }

  /**
   * The booking path's read (T041 `DEPENDENT` subject): a live dependant of THIS patient, with the
   * document decrypted for the clinic record. Anyone else's, a removed one or a malformed id: 404.
   */
  async bookable(patientId: string, id: string): Promise<BookableDependent> {
    const row = await this.owned(this.dependents, patientId, id);
    return {
      id: row.id,
      fullName: row.full_name,
      dateOfBirth: row.date_of_birth ?? null,
      gender: row.gender ?? null,
      nationalityCode: row.nationality_code ?? null,
      nationalId: row.national_id ?? null,
      nationalIdType:
        (row.national_id_type as IdentityDocumentType | null) ?? null,
    };
  }

  private async owned(
    repo: Repository<PatientDependent>,
    patientId: string,
    id: string,
  ): Promise<PatientDependent> {
    if (!UUID_RE.test(id)) throw notFound();
    const row = await repo.findOne({
      where: { id, patient_id: patientId, deleted_at: IsNull() },
    });
    if (!row) throw notFound();
    return row;
  }

  /** Serialises this patient's dependant writes (cap and duplicate checks). Released at commit. */
  private async lockPatient(em: EntityManager, patientId: string) {
    await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `patient-dependents:${patientId}`,
    ]);
  }

  /** Scoped to the patient, so the same document under two accounts does not correlate. */
  private blindIndex(patientId: string, number: string | null): string | null {
    if (!number) return null;
    return this.fieldCrypto?.blindIndex(`patient:${patientId}`, number) ?? null;
  }

  private assertEnabled(): void {
    if (this.config.get<string>('PATIENT_PORTAL_ENABLED') !== 'true')
      throw notFound();
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toView(row: PatientDependent): DependentView {
  const type = (row.national_id_type as IdentityDocumentType | null) ?? null;
  return {
    id: row.id,
    fullName: row.full_name,
    dateOfBirth: row.date_of_birth ?? null,
    gender: row.gender ?? null,
    relationship: row.relationship,
    nationalityCode: row.nationality_code ?? null,
    documentType: type,
    documentMasked: maskDocument(row.national_id),
    residency: type ? RESIDENCY[type] : null,
  };
}

/** Last four characters only; everything else is a fixed six stars (the length is not revealed). */
export function maskDocument(number: string | null | undefined): string | null {
  if (!number) return null;
  return `******${number.slice(-4)}`;
}

export function resolveDocument(
  current: { number: string | null; type: IdentityDocumentType | null },
  input: {
    number?: string | null;
    type?: IdentityDocumentType | null;
  },
): { number: string | null; type: IdentityDocumentType | null } {
  const result = resolveIdentityDocument(current, input);
  if ('error' in result) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: result.error
        .replace(/nationalIdType/g, 'documentType')
        .replace(/nationalId/g, 'documentNumber'),
      publicContext: { reason: 'DOCUMENT_INVALID' },
    });
  }
  return result.value;
}

/** US4 scenario 1: a Saudi national uses a National ID; a National ID is a Saudi national's. */
export function assertNationalityMatchesDocument(
  nationality: string | null,
  type: IdentityDocumentType | null,
): void {
  if (nationality === 'SA' && type !== null && type !== 'NATIONAL_ID') {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: 'A Saudi national uses a National ID.',
      publicContext: { reason: 'SAUDI_REQUIRES_NATIONAL_ID' },
    });
  }
  if (type === 'NATIONAL_ID' && nationality !== 'SA') {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: 'A National ID belongs to a Saudi national.',
      publicContext: { reason: 'NATIONAL_ID_REQUIRES_SAUDI' },
    });
  }
}

/** At most ten rows, already decrypted by the column transformer: compared in memory. */
function assertNoDuplicateDocument(
  live: PatientDependent[],
  number: string | null,
): void {
  if (!number) return;
  if (live.some((d) => d.national_id === number)) {
    throw new AppError(ErrorCode.CONFLICT, {
      message: 'A family member with this document is already on your account.',
      publicContext: { reason: 'DEPENDENT_DUPLICATE' },
    });
  }
}

function notFound(): AppError {
  return new AppError(ErrorCode.NOT_FOUND, {
    message: 'Family member not found',
  });
}
