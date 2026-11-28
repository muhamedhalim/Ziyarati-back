import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { NphiesPayer } from '../../../entities/Nphies/NphiesPayer';
import { NphiesTenantPayer } from '../../../entities/Nphies/NphiesTenantPayer';
import { isUuid, NPHIES_REASON, nphiesError } from '../nphies.errors';
import { NphiesProviderProfileService } from './provider-profile.service';

export interface TenantPayerInput {
  contractReference?: string | null;
  isActive?: boolean;
}

/**
 * The payers a clinic transacts with (spec 020, T050, data-model B3). The clinic owns its contracts with the
 * insurers; this records WHICH registry payers it uses, per provider profile.
 *
 * - **Only registry payers.** A payer can be linked only if it is in the platform registry, is active, and is
 *   in the SAME environment as the profile. A clinic cannot create a payer here.
 * - **Isolation.** Every operation proves the profile belongs to the calling tenant first (a foreign profile
 *   is a 404), and the database refuses a link across tenants (tenant-matched composite FK).
 * - The contract reference is free text. No contract document is stored.
 */
@Injectable()
export class NphiesTenantPayerService {
  constructor(
    @InjectRepository(NphiesTenantPayer)
    private readonly links: Repository<NphiesTenantPayer>,
    @InjectRepository(NphiesPayer)
    private readonly payers: Repository<NphiesPayer>,
    private readonly profiles: NphiesProviderProfileService,
  ) {}

  async list(
    tenantId: string,
    providerProfileId?: string,
  ): Promise<NphiesTenantPayer[]> {
    if (providerProfileId)
      await this.profiles.getForTenant(tenantId, providerProfileId);
    return this.links.find({
      where: { tenantId, ...(providerProfileId ? { providerProfileId } : {}) },
      order: { createdAt: 'ASC' },
    });
  }

  /** Links a registry payer to a profile of this clinic. Linking again reactivates and updates the same link. */
  async link(
    tenantId: string,
    providerProfileId: string,
    payerId: string,
    input: TenantPayerInput = {},
  ): Promise<NphiesTenantPayer> {
    const profile = await this.profiles.getForTenant(
      tenantId,
      providerProfileId,
    );
    const payer = await this.payers.findOne({ where: { id: payerId } });
    if (
      !payer ||
      !payer.isActive ||
      payer.environment !== profile.environment
    ) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.PAYER_NOT_FOUND,
        'The payer is not in the registry for this environment.',
      );
    }
    const existing = await this.links.findOne({
      where: { tenantId, providerProfileId, payerId },
    });
    const row =
      existing ??
      this.links.create({
        tenantId,
        providerProfileId,
        payerId,
        contractReference: null,
        codeMappingValidatedAt: null,
      });
    row.isActive = input.isActive ?? true;
    if (input.contractReference !== undefined)
      row.contractReference = input.contractReference?.trim() || null;
    return this.links.save(row);
  }

  async update(
    tenantId: string,
    id: string,
    input: TenantPayerInput,
  ): Promise<NphiesTenantPayer> {
    const row = await this.getForTenant(tenantId, id);
    if (input.isActive !== undefined) row.isActive = input.isActive;
    if (input.contractReference !== undefined)
      row.contractReference = input.contractReference?.trim() || null;
    return this.links.save(row);
  }

  async remove(tenantId: string, id: string): Promise<void> {
    const row = await this.getForTenant(tenantId, id);
    await this.links.delete({ id: row.id, tenantId });
  }

  async getForTenant(tenantId: string, id: string): Promise<NphiesTenantPayer> {
    const row = isUuid(id)
      ? await this.links.findOne({ where: { id, tenantId } })
      : null;
    if (!row) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.PAYER_NOT_FOUND,
        'Payer link not found.',
      );
    }
    return row;
  }
}
