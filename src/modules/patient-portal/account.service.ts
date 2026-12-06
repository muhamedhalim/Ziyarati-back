import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, QueryFailedError, Repository } from 'typeorm';

import { FieldEncryptionService } from '../../common/crypto/field-encryption.service';
import { AppError, ErrorCode } from '../../common/errors';
import type { IdentityDocumentType } from '../../common/validators/identity-document';
import { Patient } from '../../entities/Patients/Patient';
import { PATIENT_ACCOUNT_ERASURE_STEPS } from '../data-governance/patient-account-erasure.registry';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import {
  PatientAuthService,
  type PatientProfile,
} from '../patient-auth/patient-auth.service';
import {
  assertNationalityMatchesDocument,
  resolveDocument,
} from './dependents.service';
import type { UpdateAccountDto } from './dto/account.dto';

export const PATIENT_ACCOUNT_DELETED_EVENT = 'patient.account.deleted';

/**
 * Spec 022, task T056 — the patient's own account (contracts/patient-portal-api.md §Account).
 *
 * - **Edit**: name, email (optional, never a sign-in method, unique among live accounts — a clash is
 *   a generic 409), date of birth, gender, nationality, identity document (validated with the shared
 *   rules, Saudi ⇔ National ID, encrypted at rest, returned masked), language. The phone number is
 *   changed only through the two-code phone-change flow.
 * - **Delete**: runs `PATIENT_ACCOUNT_ERASURE_STEPS` in one transaction — sessions and clinic links
 *   revoked, family members, favourites and preferences removed, the account row cleared and
 *   deactivated. What clinics hold (their patient records, appointments, invoices) is untouched.
 *
 * Both are 404 while `PATIENT_PORTAL_ENABLED` is off.
 */
@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);

  constructor(
    @InjectRepository(Patient)
    private readonly patients: Repository<Patient>,
    private readonly auth: PatientAuthService,
    private readonly config: ConfigService,
    @Optional() private readonly fieldCrypto?: FieldEncryptionService,
  ) {}

  async update(
    me: PatientPrincipal,
    dto: UpdateAccountDto,
  ): Promise<PatientProfile> {
    this.assertEnabled();
    const patient = await this.patients.findOne({
      where: { id: me.id, deleted_at: IsNull() },
    });
    if (!patient) throw new AppError(ErrorCode.SESSION_REVOKED);

    if (dto.fullName !== undefined) patient.full_name = dto.fullName;
    if (dto.dateOfBirth !== undefined) patient.date_of_birth = dto.dateOfBirth;
    if (dto.gender !== undefined) patient.gender = dto.gender;
    if (dto.nationalityCode !== undefined)
      patient.nationality_code = dto.nationalityCode;
    if (dto.preferredLocale !== undefined)
      patient.preferred_locale = dto.preferredLocale;

    if (dto.documentNumber !== undefined || dto.documentType !== undefined) {
      const document = resolveDocument(
        {
          number: patient.national_id ?? null,
          type:
            (patient.national_id_type as IdentityDocumentType | null) ?? null,
        },
        { number: dto.documentNumber, type: dto.documentType },
      );
      patient.national_id = document.number;
      patient.national_id_type = document.type;
      patient.national_id_bidx = document.number
        ? (this.fieldCrypto?.blindIndex(`patient:${me.id}`, document.number) ??
          null)
        : null;
    }
    assertNationalityMatchesDocument(
      patient.nationality_code ?? null,
      patient.national_id
        ? ((patient.national_id_type as IdentityDocumentType | null) ?? null)
        : null,
    );

    if (dto.email !== undefined) {
      const email = dto.email || null;
      if (email && email !== (patient.email ?? null)) {
        await this.assertEmailFree(me.id, email);
      }
      patient.email = email;
    }

    try {
      await this.patients.save(patient);
    } catch (err) {
      // The partial unique index on lower(email) is the final word under a race.
      if (err instanceof QueryFailedError && /email/i.test(err.message)) {
        throw emailUnavailable();
      }
      throw err;
    }
    return this.auth.me(me.id);
  }

  async remove(me: PatientPrincipal): Promise<void> {
    this.assertEnabled();
    await this.patients.manager.transaction(async (em) => {
      for (const step of PATIENT_ACCOUNT_ERASURE_STEPS) {
        if (step.sql) await em.query(step.sql, [me.id]);
      }
    });
    // No identifiers in the log line: the id is now an empty account.
    this.logger.log({
      event: PATIENT_ACCOUNT_DELETED_EVENT,
      message: 'Patient account deleted',
    });
  }

  private async assertEmailFree(patientId: string, email: string) {
    const rows = (await this.patients.query(
      `SELECT 1 FROM "patients"
        WHERE lower("email") = lower($1) AND "deleted_at" IS NULL AND "id" <> $2 LIMIT 1`,
      [email, patientId],
    )) as unknown[];
    if (rows.length > 0) throw emailUnavailable();
  }

  private assertEnabled(): void {
    if (this.config.get<string>('PATIENT_PORTAL_ENABLED') !== 'true') {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Not found' });
    }
  }
}

function emailUnavailable(): AppError {
  return new AppError(ErrorCode.CONFLICT, {
    message: 'This email cannot be used.',
    publicContext: { reason: 'EMAIL_UNAVAILABLE' },
  });
}
