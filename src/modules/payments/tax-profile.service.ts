import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager, Not } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';

import { TenantTaxProfile } from '../../entities/Payments/TenantTaxProfile';
import { TenantTaxProfileVersion } from '../../entities/Payments/TenantTaxProfileVersion';
import { ZatcaConnectedAccount } from '../../entities/Zatca/ZatcaConnectedAccount';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import type { UpdateTaxProfileDto } from './dto/update-tax-profile.dto';

export const TAX_PROFILE_AUDIT_ACTION = 'tax_profile.updated';

/** DTO field -> version column. The one list of what a tax identity consists of. */
const FIELDS = {
  vatRegistered: 'vat_registered',
  vatNumber: 'vat_number',
  vatEffectiveFrom: 'vat_effective_from',
  legalNameAr: 'legal_name_ar',
  legalNameEn: 'legal_name_en',
  crNumber: 'cr_number',
  buildingNumber: 'building_number',
  street: 'street',
  additionalStreet: 'additional_street',
  district: 'district',
  city: 'city',
  postalCode: 'postal_code',
  province: 'province',
  businessCategory: 'business_category',
} as const satisfies Record<
  keyof UpdateTaxProfileDto,
  keyof TenantTaxProfileVersion
>;

type Field = keyof typeof FIELDS;
const ENTRIES = Object.entries(FIELDS) as Array<
  [Field, (typeof FIELDS)[Field]]
>;

export type TaxProfileView = Required<UpdateTaxProfileDto>;

export interface TaxProfileResponse {
  /** Set by the platform, never by the clinic. */
  vatInvoicingEnabled: boolean;
  profile: TaxProfileView | null;
}

const toView = (version: TenantTaxProfileVersion): TaxProfileView =>
  Object.fromEntries(
    ENTRIES.map(([field, column]) => [field, version[column] ?? null]),
  ) as unknown as TaxProfileView;

@Injectable()
export class TaxProfileService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
  ) {}

  async get(tenantId: string): Promise<TaxProfileResponse> {
    return this.read(this.dataSource.manager, tenantId);
  }

  /** Saves a new version and makes it current; saving what is already current changes nothing. */
  async update(
    tenantId: string,
    dto: UpdateTaxProfileDto,
    actorUserId: string,
  ): Promise<TaxProfileResponse> {
    const changed = await this.dataSource.transaction(async (manager) => {
      await manager.query(
        `INSERT INTO "tenant_tax_profiles" ("tenantId") VALUES ($1)
         ON CONFLICT ("tenantId") DO NOTHING`,
        [tenantId],
      );
      const profiles = manager.getRepository(TenantTaxProfile);
      const profile = await profiles.findOneOrFail({
        where: { tenantId },
        lock: { mode: 'pessimistic_write' },
      });
      const current = (await this.read(manager, tenantId)).profile;
      const next = Object.fromEntries(
        ENTRIES.map(([field]) => [field, dto[field] ?? null]),
      ) as unknown as TaxProfileView;
      const differing = ENTRIES.filter(
        ([field]) => !current || current[field] !== next[field],
      ).map(([field]) => field);
      if (differing.length === 0) return null;

      if (
        differing.includes('vatNumber') ||
        differing.includes('vatRegistered')
      ) {
        await this.assertVatIdentityFree(manager, tenantId, next);
      }

      const versions = manager.getRepository(TenantTaxProfileVersion);
      const version = await versions.save(
        versions.create({
          tenantId,
          created_by_user_id: actorUserId,
          ...Object.fromEntries(
            ENTRIES.map(([field, column]) => [column, next[field]]),
          ),
        }),
      );
      await profiles.update(
        { tenantId: profile.tenantId },
        { current_version_id: version.id },
      );
      return { versionId: version.id, fields: differing };
    });

    if (changed) {
      await this.activity.record({
        tenantId,
        actorUserId,
        action: TAX_PROFILE_AUDIT_ACTION,
        entityType: 'tenant_tax_profile',
        entityId: changed.versionId,
        after: { changedFields: changed.fields },
      });
    }
    return this.get(tenantId);
  }

  /** A connected production account belongs to one VAT number; moving it is a platform task. */
  private async assertVatIdentityFree(
    manager: EntityManager,
    tenantId: string,
    next: TaxProfileView,
  ): Promise<void> {
    const account = await manager.getRepository(ZatcaConnectedAccount).findOne({
      where: { tenantId, environment: 'production', status: Not('ARCHIVED') },
    });
    if (
      account &&
      (!next.vatRegistered || next.vatNumber !== account.vat_number)
    ) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'The VAT number is connected to e-invoicing; contact support to change it',
        publicContext: { reason: 'ZATCA_VAT_CHANGED' },
      });
    }
  }

  private async read(
    manager: EntityManager,
    tenantId: string,
  ): Promise<TaxProfileResponse> {
    const profile = await manager
      .getRepository(TenantTaxProfile)
      .findOne({ where: { tenantId } });
    const version = profile?.current_version_id
      ? await manager.getRepository(TenantTaxProfileVersion).findOne({
          where: { id: profile.current_version_id, tenantId },
        })
      : null;
    return {
      vatInvoicingEnabled: profile?.vat_invoicing_enabled ?? false,
      profile: version ? toView(version) : null,
    };
  }
}
