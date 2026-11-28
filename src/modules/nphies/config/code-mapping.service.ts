import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { NphiesCodeMapping } from '../../../entities/Nphies/NphiesCodeMapping';
import { NphiesCodeSystem } from '../../../entities/Nphies/NphiesCodeSystem';
import { isUuid, NPHIES_REASON, nphiesError } from '../nphies.errors';
import {
  isSyntheticCodeSystem,
  NphiesCodeListImportService,
} from './code-list-import.service';
import { NphiesTenantPayerService } from './tenant-payer.service';

/** The internal claim classes. The NPHIES `Claim.type` literal for each is PENDING OQ-TRM-03. */
export const CLAIM_TYPES = ['PROFESSIONAL', 'DENTAL', 'VISION'] as const;
export type ClaimType = (typeof CLAIM_TYPES)[number];

export interface CodeMappingInput {
  serviceId: string;
  claimType: ClaimType;
  /** The code is named by the list it belongs to and its value. There is no free-text path. */
  codeSystemUri: string;
  code: string;
  /** Optional second, internal coding (OQ-TRM-02). */
  internalCode?: string | null;
  validFrom?: string | null;
  validTo?: string | null;
}

/**
 * Maps a clinic's service to an NPHIES code (spec 020, T054, data-model B5, RD-06).
 *
 * - **Codes only from imported lists.** The caller names a code system and a code; the code must exist in
 *   the ACTIVE imported version of that list and be active. A free-text code is refused. Nothing here
 *   contains a code of its own.
 * - **Synthetic lists are test-only.** A code of a SYNTHETIC list can be mapped only while the process
 *   environment is `disabled` or `simulated`; OBA and production refuse it.
 * - **Tenant-scoped.** The service must belong to the calling clinic. The service is referenced by id only,
 *   so a deleted service does not break a stored mapping.
 * - **Per-payer validation record.** A reviewer records that a mapping was validated with a given payer; the
 *   payer must be one the clinic is linked to. The record is the id list on the mapping, with the reviewer
 *   and time in the audit trail of the caller.
 */
@Injectable()
export class NphiesCodeMappingService {
  constructor(
    @InjectRepository(NphiesCodeMapping)
    private readonly mappings: Repository<NphiesCodeMapping>,
    @InjectRepository(NphiesCodeSystem)
    private readonly systems: Repository<NphiesCodeSystem>,
    @InjectDataSource() private readonly db: DataSource,
    private readonly codeLists: NphiesCodeListImportService,
    private readonly tenantPayers: NphiesTenantPayerService,
    private readonly config: ConfigService,
  ) {}

  async list(
    tenantId: string,
    serviceId?: string,
  ): Promise<NphiesCodeMapping[]> {
    return this.mappings.find({
      where: { tenantId, ...(serviceId ? { serviceId } : {}) },
      order: { createdAt: 'ASC' },
    });
  }

  /** Creates the mapping, or returns the existing identical one (service, claim type and code are unique). */
  async map(
    tenantId: string,
    input: CodeMappingInput,
  ): Promise<NphiesCodeMapping> {
    if (!CLAIM_TYPES.includes(input.claimType)) {
      throw nphiesError(
        ErrorCode.UNPROCESSABLE_ENTITY,
        NPHIES_REASON.CODE_NOT_IMPORTED,
        'The claim type is not supported.',
        { detail: 'CLAIM_TYPE_UNSUPPORTED' },
      );
    }
    await this.assertServiceInTenant(tenantId, input.serviceId);

    const code = await this.codeLists.findCode(
      input.codeSystemUri,
      input.code,
      input.validFrom ? { onDate: input.validFrom } : {},
    );
    if (!code) {
      throw nphiesError(
        ErrorCode.UNPROCESSABLE_ENTITY,
        NPHIES_REASON.CODE_NOT_IMPORTED,
        'The code is not in an imported code list. Free-text codes are not accepted.',
        { detail: 'CODE_NOT_IN_IMPORTED_LIST' },
      );
    }
    const system = await this.systems.findOne({
      where: { id: code.codeSystemId },
    });
    if (system && isSyntheticCodeSystem(system) && !this.syntheticAllowed()) {
      throw nphiesError(
        ErrorCode.UNPROCESSABLE_ENTITY,
        NPHIES_REASON.CODE_NOT_IMPORTED,
        'A synthetic test list cannot be used outside the simulator.',
        { detail: 'SYNTHETIC_LIST_NOT_ALLOWED' },
      );
    }

    const existing = await this.mappings.findOne({
      where: {
        tenantId,
        serviceId: input.serviceId,
        claimType: input.claimType,
        codeId: code.id,
      },
    });
    const row =
      existing ??
      this.mappings.create({
        tenantId,
        serviceId: input.serviceId,
        claimType: input.claimType,
        codeId: code.id,
        validatedWithPayerIds: [],
      });
    if (input.internalCode !== undefined)
      row.internalCode = input.internalCode?.trim() || null;
    if (input.validFrom !== undefined) row.validFrom = input.validFrom;
    if (input.validTo !== undefined) row.validTo = input.validTo;
    return this.mappings.save(row);
  }

  /** Records that this mapping was validated with a payer the clinic is linked to. Idempotent. */
  async recordPayerValidation(
    tenantId: string,
    mappingId: string,
    payerId: string,
  ): Promise<NphiesCodeMapping> {
    const row = await this.getForTenant(tenantId, mappingId);
    const linked = (await this.tenantPayers.list(tenantId)).some(
      (l) => l.payerId === payerId && l.isActive,
    );
    if (!linked) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.PAYER_NOT_FOUND,
        'The clinic is not linked to this payer.',
      );
    }
    if (!row.validatedWithPayerIds.includes(payerId)) {
      row.validatedWithPayerIds = [...row.validatedWithPayerIds, payerId];
      await this.mappings.save(row);
    }
    return row;
  }

  async remove(tenantId: string, mappingId: string): Promise<void> {
    const row = await this.getForTenant(tenantId, mappingId);
    await this.mappings.delete({ id: row.id, tenantId });
  }

  async getForTenant(tenantId: string, id: string): Promise<NphiesCodeMapping> {
    const row = isUuid(id)
      ? await this.mappings.findOne({ where: { id, tenantId } })
      : null;
    if (!row) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.CODE_NOT_IMPORTED,
        'Code mapping not found.',
      );
    }
    return row;
  }

  /** Synthetic lists are allowed only while the process cannot talk to NPHIES for real. */
  private syntheticAllowed(): boolean {
    const env = String(this.config.get('NPHIES_ENVIRONMENT') ?? 'disabled');
    return env === 'disabled' || env === 'simulated';
  }

  private async assertServiceInTenant(
    tenantId: string,
    serviceId: string,
  ): Promise<void> {
    const found: unknown[] = isUuid(serviceId)
      ? await this.db.query(
          `SELECT 1 FROM "services" WHERE "id" = $1 AND "tenantId" = $2 AND "deleted_at" IS NULL`,
          [serviceId, tenantId],
        )
      : [];
    if (found.length === 0) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.CODE_NOT_IMPORTED,
        'Service not found.',
        { detail: 'SERVICE_NOT_FOUND' },
      );
    }
  }
}
