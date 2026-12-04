import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import {
  TenantTaxProfile,
  type ZatcaStage,
} from '../../../entities/Payments/TenantTaxProfile';
import { TenantTaxProfileVersion } from '../../../entities/Payments/TenantTaxProfileVersion';
import { Tenant } from '../../../entities/SaaS-Core/Tenant';
import { TenantVerificationDocument } from '../../../entities/SaaS-Core/TenantVerificationDocument';
import { VerificationDocStatus } from '../../../entities/enums';
import { IN_FLIGHT_DOCUMENT_STATUSES } from '../../../entities/Zatca/ZatcaDocument';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { refuse } from '../onboarding/zatca-refusal';
import { WafeqZatcaClient } from '../wafeq/wafeq-zatca.client';
import type { ZatcaEnvironment } from '../wafeq/wafeq-zatca.types';
import { ZatcaConfig } from '../zatca.config';
import type { SetZatcaStageDto } from './dto/set-zatca-stage.dto';

export const ZATCA_STAGE_AUDIT_ACTION = 'zatca.stage.changed';

/** What stands between a clinic and each switch. */
export interface ZatcaReadiness {
  vatRegisteredProfile: boolean;
  taxProfileComplete: boolean;
  vatCertificateApproved: boolean;
  simulationAvailable: boolean;
  productionAvailable: boolean;
}

export interface ZatcaTenantOverview {
  stage: ZatcaStage;
  vatInvoicing: boolean;
  readiness: ZatcaReadiness;
  /** Insured invoices are held, never reported (J3). */
  insuredInvoices: number;
  accounts: Array<{
    environment: ZatcaEnvironment;
    status: string;
    reportingStartedAt: Date | null;
    activeDevices: number;
  }>;
  documents: Array<{
    environment: ZatcaEnvironment;
    status: string;
    count: number;
  }>;
}

/**
 * The go-live switch (spec 021, phase 9): only the platform turns VAT invoicing on and chooses a
 * clinic's e-invoicing stage. What is reported to production cannot be removed, so production
 * needs every check, and each change is written to the clinic's activity log.
 */
@Injectable()
export class ZatcaPlatformService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ZatcaConfig,
    private readonly client: WafeqZatcaClient,
    private readonly activity: ActivityAuditService,
  ) {}

  async overview(
    tenantId: string,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<ZatcaTenantOverview> {
    await this.requireTenant(manager, tenantId);
    const profile = await manager
      .getRepository(TenantTaxProfile)
      .findOne({ where: { tenantId } });
    const accounts: ZatcaTenantOverview['accounts'] = await manager.query(
      `SELECT a."environment", a."status",
              a."reporting_started_at" AS "reportingStartedAt",
              (SELECT count(*)::int FROM "zatca_devices" d
                WHERE d."tenantId" = a."tenantId" AND d."connected_account_id" = a."id"
                  AND d."status" = 'ACTIVE') AS "activeDevices"
         FROM "zatca_connected_accounts" a
        WHERE a."tenantId" = $1 AND a."status" <> 'ARCHIVED'
        ORDER BY a."environment"`,
      [tenantId],
    );
    const documents: ZatcaTenantOverview['documents'] = await manager.query(
      `SELECT "environment", "status", count(*)::int AS "count"
         FROM "zatca_documents" WHERE "tenantId" = $1
        GROUP BY 1, 2 ORDER BY 1, 2`,
      [tenantId],
    );
    const [insured]: Array<{ count: number }> = await manager.query(
      `SELECT count(*)::int AS count FROM "invoices"
        WHERE "tenantId" = $1 AND "payment_status" = 'INSURANCE' AND "deleted_at" IS NULL`,
      [tenantId],
    );
    return {
      stage: profile?.zatca_stage ?? 'OFF',
      vatInvoicing: profile?.vat_invoicing_enabled ?? false,
      readiness: await this.readiness(manager, tenantId, profile),
      insuredInvoices: insured.count,
      accounts,
      documents,
    };
  }

  async setStage(
    tenantId: string,
    actorUserId: string,
    dto: SetZatcaStageDto,
  ): Promise<ZatcaTenantOverview> {
    const change = await this.dataSource.transaction(async (manager) => {
      await this.requireTenant(manager, tenantId);
      // One switch at a time per clinic, whether or not its profile row exists yet.
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `zatca-stage:${tenantId}`,
      ]);
      const profiles = manager.getRepository(TenantTaxProfile);
      const profile = await profiles.findOne({ where: { tenantId } });
      const before = {
        stage: profile?.zatca_stage ?? 'OFF',
        vatInvoicing: profile?.vat_invoicing_enabled ?? false,
      };
      const after = {
        stage: dto.stage ?? before.stage,
        vatInvoicing: dto.vatInvoicing ?? before.vatInvoicing,
      };
      if (
        after.stage === before.stage &&
        after.vatInvoicing === before.vatInvoicing
      ) {
        return null;
      }
      await this.check(manager, tenantId, profile, before, after, dto);
      const now = new Date();
      await profiles.save(
        profiles.create({
          ...(profile ?? { tenantId, current_version_id: null }),
          zatca_stage: after.stage,
          vat_invoicing_enabled: after.vatInvoicing,
          vat_invoicing_changed_at:
            after.vatInvoicing === before.vatInvoicing
              ? (profile?.vat_invoicing_changed_at ?? null)
              : now,
          zatca_stage_changed_at:
            after.stage === before.stage
              ? (profile?.zatca_stage_changed_at ?? null)
              : now,
        }),
      );
      return { before, after };
    });
    if (change) {
      await this.activity.record({
        tenantId,
        actorUserId,
        action: ZATCA_STAGE_AUDIT_ACTION,
        entityType: 'tenant_tax_profile',
        entityId: tenantId,
        before: change.before,
        after: {
          ...change.after,
          reason: dto.reason,
          enterpriseCapacityConfirmed: dto.enterpriseCapacityConfirmed === true,
          insuredHoldAccepted: dto.insuredHoldAccepted === true,
        },
      });
    }
    return this.overview(tenantId);
  }

  /** The provider's own usage figures for one environment, for the platform only. */
  async usage(environment: ZatcaEnvironment) {
    try {
      this.config.apiKeyFor(environment);
    } catch {
      return { environment, available: false as const };
    }
    const response = await this.client.getUsage({ environment });
    return response.ok
      ? { environment, available: true as const, usage: response.data }
      : {
          environment,
          available: false as const,
          httpStatus: response.status,
        };
  }

  private async check(
    manager: EntityManager,
    tenantId: string,
    profile: TenantTaxProfile | null,
    before: { stage: ZatcaStage; vatInvoicing: boolean },
    after: { stage: ZatcaStage; vatInvoicing: boolean },
    dto: SetZatcaStageDto,
  ): Promise<void> {
    const ready = await this.readiness(manager, tenantId, profile);
    const need = (ok: boolean, reason: string, message: string) => {
      if (!ok) throw refuse(reason, message);
    };
    if (after.vatInvoicing && !before.vatInvoicing) {
      need(
        ready.vatRegisteredProfile,
        'NO_VAT_PROFILE',
        'The clinic has no VAT-registered tax profile',
      );
    }
    need(
      after.stage === 'OFF' || after.vatInvoicing,
      'VAT_INVOICING_OFF',
      'E-invoicing needs VAT invoicing to be on',
    );
    if (after.stage === before.stage) return;

    if (before.stage === 'PRODUCTION') {
      const [open]: Array<{ count: number }> = await manager.query(
        `SELECT count(*)::int AS count FROM "zatca_documents"
          WHERE "tenantId" = $1 AND "environment" = 'production' AND "status" = ANY($2::text[])`,
        [tenantId, [...IN_FLIGHT_DOCUMENT_STATUSES]],
      );
      need(
        open.count === 0,
        'DOCUMENTS_IN_FLIGHT',
        'Documents are still being resolved with ZATCA',
      );
    }
    if (after.stage === 'OFF') return;
    need(
      ready.taxProfileComplete,
      'PROFILE_INCOMPLETE',
      'The tax profile is incomplete',
    );
    if (after.stage === 'SIMULATION') {
      // Where production is served, real patients' invoices must not go to the test environment.
      need(
        ready.simulationAvailable,
        'SIMULATION_NOT_AVAILABLE',
        'This deployment does not run clinics in simulation',
      );
      return;
    }
    need(
      ready.productionAvailable,
      'PRODUCTION_NOT_AVAILABLE',
      'This deployment may not use ZATCA production',
    );
    need(
      ready.vatCertificateApproved,
      'VAT_CERTIFICATE_NOT_APPROVED',
      'The VAT certificate has not been approved',
    );
    need(
      dto.enterpriseCapacityConfirmed === true,
      'ENTERPRISE_NOT_CONFIRMED',
      'Confirm that the provider plan covers one more clinic',
    );
    const [insured]: Array<{ count: number }> = await manager.query(
      `SELECT count(*)::int AS count FROM "invoices"
        WHERE "tenantId" = $1 AND "payment_status" = 'INSURANCE' AND "deleted_at" IS NULL`,
      [tenantId],
    );
    need(
      insured.count === 0 || dto.insuredHoldAccepted === true,
      'INSURED_HOLD_NOT_ACCEPTED',
      'This clinic has insured invoices, which are held and cannot be printed',
    );
  }

  private async readiness(
    manager: EntityManager,
    tenantId: string,
    profile: TenantTaxProfile | null,
  ): Promise<ZatcaReadiness> {
    const version = profile?.current_version_id
      ? await manager.getRepository(TenantTaxProfileVersion).findOne({
          where: { id: profile.current_version_id, tenantId },
        })
      : null;
    const certificate = await manager
      .getRepository(TenantVerificationDocument)
      .findOne({
        where: {
          tenant: { id: tenantId },
          doc_type: 'vat_certificate',
          status: VerificationDocStatus.APPROVED,
        },
        select: { id: true },
      });
    const production = this.canCall('production');
    return {
      vatRegisteredProfile: !!version?.vat_registered,
      taxProfileComplete: !!(
        version?.vat_registered && version.business_category
      ),
      vatCertificateApproved: !!certificate,
      simulationAvailable:
        this.config.mode === 'simulation' && this.canCall('simulation'),
      productionAvailable: production,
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

  private async requireTenant(
    manager: EntityManager,
    tenantId: string,
  ): Promise<void> {
    const found = await manager
      .getRepository(Tenant)
      .existsBy({ id: tenantId });
    if (!found) {
      throw new AppError(ErrorCode.TENANT_NOT_FOUND, {
        message: 'Clinic not found',
      });
    }
  }
}
