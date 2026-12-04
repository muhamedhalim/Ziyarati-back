import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import {
  TenantTaxProfile,
  type ZatcaStage,
} from '../../../entities/Payments/TenantTaxProfile';
import { TenantTaxProfileVersion } from '../../../entities/Payments/TenantTaxProfileVersion';
import { ZatcaConfig } from '../zatca.config';
import type { ZatcaEnvironment } from '../wafeq/wafeq-zatca.types';
import { refuse } from './zatca-refusal';

export interface ZatcaEligibility {
  stage: ZatcaStage;
  /** The environment the clinic's stage points at; null while the stage is OFF. */
  environment: ZatcaEnvironment | null;
  /** Whether this deployment can talk to that environment. */
  providerAvailable: boolean;
  version: TenantTaxProfileVersion | null;
  taxProfileComplete: boolean;
}

export interface Onboardable {
  environment: ZatcaEnvironment;
  version: TenantTaxProfileVersion & { vat_number: string };
}

const ENVIRONMENT: Record<ZatcaStage, ZatcaEnvironment | null> = {
  OFF: null,
  SIMULATION: 'simulation',
  PRODUCTION: 'production',
};

/** Whether a clinic may onboard, and into which environment. Decided from stored state only. */
@Injectable()
export class ZatcaEligibilityService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ZatcaConfig,
  ) {}

  async describe(
    tenantId: string,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<ZatcaEligibility> {
    const profile = await manager
      .getRepository(TenantTaxProfile)
      .findOne({ where: { tenantId } });
    const version = profile?.current_version_id
      ? await manager.getRepository(TenantTaxProfileVersion).findOne({
          where: { id: profile.current_version_id, tenantId },
        })
      : null;
    const stage = profile?.zatca_stage ?? 'OFF';
    const environment = ENVIRONMENT[stage];
    return {
      stage,
      environment,
      providerAvailable: environment !== null && this.canCall(environment),
      version,
      // The database already requires the address and identity of a registered clinic; the
      // provider also needs the business category.
      taxProfileComplete: Boolean(
        version?.vat_registered && version.business_category,
      ),
    };
  }

  async require(tenantId: string): Promise<Onboardable> {
    const state = await this.describe(tenantId);
    if (!state.environment) {
      throw refuse(
        'ZATCA_NOT_ENABLED',
        'E-invoicing is not enabled for this clinic',
      );
    }
    if (!state.providerAvailable) {
      throw refuse(
        'ZATCA_UNAVAILABLE',
        'E-invoicing is not available on this server',
      );
    }
    if (!state.taxProfileComplete) {
      throw refuse(
        'TAX_PROFILE_INCOMPLETE',
        'Complete the VAT registration and business category in the tax profile first',
      );
    }
    return {
      environment: state.environment,
      version: state.version as Onboardable['version'],
    };
  }

  private canCall(environment: ZatcaEnvironment): boolean {
    try {
      this.config.apiKeyFor(environment);
      return true;
    } catch {
      return false;
    }
  }
}
