import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { ErrorCode } from '../../../common/errors';
import {
  isSyntheticCodeSystem,
  NphiesCodeListImportService,
} from '../config/code-list-import.service';
import { NPHIES_REASON, nphiesError } from '../nphies.errors';

/**
 * What a clinical diagnosis looks like where it is recorded today: a free-text label and an optional free-text
 * code (`ClinicalDiagnosisDataDto`, `src/modules/medical-records/dto/clinical-entry-data.dto.ts`). Only the code
 * is read here; the label is never used as a code.
 */
export interface ClinicalDiagnosisInput {
  label?: string;
  code?: string | null;
}

/** A diagnosis that passed the guard: the id of the IMPORTED code and its canonical value. */
export interface CodedDiagnosis {
  codeId: string;
  code: string;
  codeSystemUri: string;
  codeSystemVersion: string;
}

export interface DiagnosisCodingOptions {
  /**
   * The code system URI of the imported ICD-10-AM list. It is NOT known yet (MISS-02, OQ-TRM-01): the caller
   * supplies it from configuration once the official list has been imported by task T052, and nothing in this
   * file invents one.
   */
  codeSystemUri: string;
  /** Date of service (YYYY-MM-DD): the code must be valid on that day. */
  onDate?: string;
}

/**
 * The diagnosis coding guard (spec 020, T055, R-13, RD-06).
 *
 * Only a code that exists in the ACTIVE imported ICD-10-AM list version, and is active on the date of
 * service, is accepted. The clinic's free-text code is NEVER sent raw: it is looked up exactly (after
 * trimming) and, if found, replaced by the imported code; if not found, the diagnosis is refused BEFORE
 * anything is persisted or transmitted. A diagnosis with no code at all is refused too: a label is not a code.
 *
 * The clinical edits (billable, principal versus secondary, age, gender) come from the official list
 * attributes and are task T056, blocked by MISS-02; they are not guessed here.
 */
@Injectable()
export class DiagnosisCodingValidator {
  constructor(
    private readonly codeLists: NphiesCodeListImportService,
    private readonly config: ConfigService,
  ) {}

  /** The imported code for one diagnosis, or a 422 refusal. */
  async resolve(
    diagnosis: ClinicalDiagnosisInput,
    opts: DiagnosisCodingOptions,
  ): Promise<CodedDiagnosis> {
    const refuse = (detail: string) =>
      nphiesError(
        ErrorCode.UNPROCESSABLE_ENTITY,
        NPHIES_REASON.CODE_NOT_IMPORTED,
        'The diagnosis code is not in the imported diagnosis code list.',
        { detail },
      );
    const raw = diagnosis.code?.trim();
    if (!raw) throw refuse('DIAGNOSIS_CODE_MISSING');
    if (!opts.codeSystemUri?.trim()) throw refuse('NO_ACTIVE_LIST');

    const system = await this.codeLists.getActiveVersion(opts.codeSystemUri);
    if (!system) throw refuse('NO_ACTIVE_LIST');
    if (isSyntheticCodeSystem(system) && !this.syntheticAllowed()) {
      throw refuse('SYNTHETIC_LIST_NOT_ALLOWED');
    }
    const found = await this.codeLists.findCode(opts.codeSystemUri, raw, {
      version: system.version,
      ...(opts.onDate ? { onDate: opts.onDate } : {}),
    });
    if (!found) throw refuse('DIAGNOSIS_CODE_NOT_LISTED');
    return {
      codeId: found.id,
      code: found.code,
      codeSystemUri: system.uri,
      codeSystemVersion: system.version,
    };
  }

  /**
   * Every diagnosis of a claim. All must pass: the first refusal is thrown, so nothing partial is built.
   * Sequence numbers start at 1, in the order given.
   */
  async resolveAll(
    diagnoses: readonly ClinicalDiagnosisInput[],
    opts: DiagnosisCodingOptions,
  ): Promise<Array<CodedDiagnosis & { sequence: number }>> {
    if (diagnoses.length === 0) {
      throw nphiesError(
        ErrorCode.UNPROCESSABLE_ENTITY,
        NPHIES_REASON.CODE_NOT_IMPORTED,
        'A claim needs at least one coded diagnosis.',
        { detail: 'NO_DIAGNOSIS' },
      );
    }
    const out: Array<CodedDiagnosis & { sequence: number }> = [];
    for (const [i, d] of diagnoses.entries()) {
      out.push({ ...(await this.resolve(d, opts)), sequence: i + 1 });
    }
    return out;
  }

  /** A synthetic list is test-only: it is accepted while the process cannot reach NPHIES for real. */
  private syntheticAllowed(): boolean {
    const env = String(this.config.get('NPHIES_ENVIRONMENT') ?? 'disabled');
    return env === 'disabled' || env === 'simulated';
  }
}
