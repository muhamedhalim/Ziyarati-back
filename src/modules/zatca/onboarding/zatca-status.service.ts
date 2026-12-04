import { Injectable } from '@nestjs/common';
import { DataSource, Not } from 'typeorm';

import type { ZatcaStage } from '../../../entities/Payments/TenantTaxProfile';
import {
  ZatcaConnectedAccount,
  type ZatcaAccountStatus,
} from '../../../entities/Zatca/ZatcaConnectedAccount';
import type { ZatcaDeviceView } from './device-view';
import { DeviceService } from './device.service';
import { ZatcaEligibilityService } from './zatca-eligibility.service';

export interface ZatcaAccountView {
  status: ZatcaAccountStatus;
  failureCode: string | null;
  vatNumber: string;
  /** False when the tax profile's VAT number changed after the account was connected. */
  matchesTaxProfile: boolean;
}

export interface ZatcaStatusView {
  stage: ZatcaStage;
  providerAvailable: boolean;
  taxProfileComplete: boolean;
  account: ZatcaAccountView | null;
  /** Devices of the stage's environment. */
  devices: ZatcaDeviceView[];
}

@Injectable()
export class ZatcaStatusService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly eligibility: ZatcaEligibilityService,
    private readonly devices: DeviceService,
  ) {}

  async status(tenantId: string): Promise<ZatcaStatusView> {
    const state = await this.eligibility.describe(tenantId);
    const account = state.environment
      ? await this.dataSource.getRepository(ZatcaConnectedAccount).findOne({
          where: {
            tenantId,
            environment: state.environment,
            status: Not('ARCHIVED'),
          },
        })
      : null;
    const devices = state.environment ? await this.devices.list(tenantId) : [];
    return {
      stage: state.stage,
      providerAvailable: state.providerAvailable,
      taxProfileComplete: state.taxProfileComplete,
      account: account && {
        status: account.status,
        failureCode: account.failure_code,
        vatNumber: account.vat_number,
        matchesTaxProfile: account.vat_number === state.version?.vat_number,
      },
      devices: devices.filter((d) => d.environment === state.environment),
    };
  }
}
