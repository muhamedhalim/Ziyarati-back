import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { FieldEncryptionService } from '../../../common/crypto/field-encryption.service';
import { InsuranceCoverage } from '../../../entities/Nphies/InsuranceCoverage';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { isUuid, NPHIES_REASON, nphiesError } from '../nphies.errors';
import type { CreateCoverageDto, UpdateCoverageDto } from './dto/coverage.dto';

/** Audit actions (additive, Principle XX). The member id is never written to the audit trail. */
export const NPHIES_COVERAGE_AUDIT = {
  CREATED: 'nphies.coverage.create',
  UPDATED: 'nphies.coverage.update',
} as const;

/**
 * The member id as it may be shown: the last four characters of an id of eight or more, otherwise nothing. The mask
 * has a fixed length, so it does not reveal how long the id is.
 */
export function maskMemberId(memberId: string | null | undefined): string {
  if (!memberId) return '';
  return memberId.length >= 8 ? `****${memberId.slice(-4)}` : '****';
}

export interface CoverageView {
  id: string;
  customerId: string;
  payerId: string;
  /** Masked: the decrypted member id is never returned (T096). */
  memberIdMasked: string;
  policyNumber: string | null;
  classCode: string | null;
  network: string | null;
  relationshipToSubscriber: string | null;
  subscriberCustomerId: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  status: string;
  source: string;
  lastEligibilityCheckId: string | null;
}

function view(c: InsuranceCoverage): CoverageView {
  return {
    id: c.id,
    customerId: c.customerId,
    payerId: c.payerId,
    memberIdMasked: maskMemberId(c.memberIdEnc),
    policyNumber: c.policyNumber,
    classCode: c.classCode,
    network: c.network,
    relationshipToSubscriber: c.relationshipToSubscriber,
    subscriberCustomerId: c.subscriberCustomerId,
    periodStart: c.periodStart,
    periodEnd: c.periodEnd,
    status: c.status,
    source: c.source,
    lastEligibilityCheckId: c.lastEligibilityCheckId,
  };
}

const customerNotFound = () =>
  nphiesError(
    ErrorCode.NOT_FOUND,
    NPHIES_REASON.CUSTOMER_NOT_FOUND,
    'Customer not found.',
  );

/**
 * Insurance coverages of a customer (spec 020, task T096; data-model C2).
 *
 * Tenant isolation is enforced here AND by the database (`insurance_coverage_same_tenant()`): every query names the
 * tenant, a customer, subscriber or coverage of another clinic is reported as not found (never as forbidden), and a
 * malformed id never reaches the database. The member id is encrypted by the column transformer and by this service
 * given a tenant-scoped blind index; it is returned masked only.
 */
@Injectable()
export class CoverageService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly fieldEncryption: FieldEncryptionService,
    private readonly audit: ActivityAuditService,
  ) {}

  async list(tenantId: string, customerId: string): Promise<CoverageView[]> {
    await this.assertCustomer(tenantId, customerId);
    const rows = await this.dataSource.getRepository(InsuranceCoverage).find({
      where: { tenantId, customerId },
      order: { createdAt: 'DESC' },
    });
    return rows.map(view);
  }

  async get(
    tenantId: string,
    customerId: string,
    coverageId: string,
  ): Promise<CoverageView> {
    return view(await this.load(tenantId, customerId, coverageId));
  }

  async create(
    tenantId: string,
    actorUserId: string | null,
    customerId: string,
    dto: CreateCoverageDto,
  ): Promise<CoverageView> {
    await this.assertCustomer(tenantId, customerId);
    await this.assertPayer(dto.payerId);
    if (dto.subscriberCustomerId)
      await this.assertCustomer(tenantId, dto.subscriberCustomerId);
    this.assertPeriod(dto.periodStart, dto.periodEnd);

    const repo = this.dataSource.getRepository(InsuranceCoverage);
    const saved = await repo.save(
      repo.create({
        tenantId,
        customerId,
        payerId: dto.payerId,
        memberIdEnc: dto.memberId,
        memberIdBidx: this.fieldEncryption.blindIndex(tenantId, dto.memberId),
        policyNumber: dto.policyNumber ?? null,
        classCode: dto.classCode ?? null,
        network: dto.network ?? null,
        relationshipToSubscriber: dto.relationshipToSubscriber ?? null,
        subscriberCustomerId: dto.subscriberCustomerId ?? null,
        periodStart: dto.periodStart ?? null,
        periodEnd: dto.periodEnd ?? null,
        // A typed coverage is never ACTIVE: only a completed eligibility check says so.
        status: 'UNVERIFIED',
        source: 'MANUAL',
      }),
    );
    await this.audit.record({
      tenantId,
      action: NPHIES_COVERAGE_AUDIT.CREATED,
      entityType: 'InsuranceCoverage',
      entityId: saved.id,
      actorUserId,
      after: { payerId: saved.payerId, status: saved.status },
    });
    return view(saved);
  }

  async update(
    tenantId: string,
    actorUserId: string | null,
    customerId: string,
    coverageId: string,
    dto: UpdateCoverageDto,
  ): Promise<CoverageView> {
    const row = await this.load(tenantId, customerId, coverageId);
    const before = { payerId: row.payerId, status: row.status };

    if (dto.payerId !== undefined && dto.payerId !== row.payerId) {
      await this.assertPayer(dto.payerId);
      row.payerId = dto.payerId;
      this.resetVerification(row);
    }
    if (dto.memberId !== undefined && dto.memberId !== row.memberIdEnc) {
      row.memberIdEnc = dto.memberId;
      row.memberIdBidx = this.fieldEncryption.blindIndex(
        tenantId,
        dto.memberId,
      );
      this.resetVerification(row);
    }
    if (dto.subscriberCustomerId !== undefined) {
      await this.assertCustomer(tenantId, dto.subscriberCustomerId);
      row.subscriberCustomerId = dto.subscriberCustomerId;
    }
    if (dto.policyNumber !== undefined) row.policyNumber = dto.policyNumber;
    if (dto.classCode !== undefined) row.classCode = dto.classCode;
    if (dto.network !== undefined) row.network = dto.network;
    if (dto.relationshipToSubscriber !== undefined)
      row.relationshipToSubscriber = dto.relationshipToSubscriber;
    if (dto.periodStart !== undefined) row.periodStart = dto.periodStart;
    if (dto.periodEnd !== undefined) row.periodEnd = dto.periodEnd;
    this.assertPeriod(row.periodStart, row.periodEnd);
    if (dto.status !== undefined) row.status = dto.status;

    const saved = await this.dataSource
      .getRepository(InsuranceCoverage)
      .save(row);
    await this.audit.record({
      tenantId,
      action: NPHIES_COVERAGE_AUDIT.UPDATED,
      entityType: 'InsuranceCoverage',
      entityId: saved.id,
      actorUserId,
      before,
      after: { payerId: saved.payerId, status: saved.status },
    });
    return view(saved);
  }

  /** A changed payer or member id no longer describes the coverage that was verified. */
  private resetVerification(row: InsuranceCoverage): void {
    row.status = 'UNVERIFIED';
    row.lastEligibilityCheckId = null;
  }

  private assertPeriod(start?: string | null, end?: string | null): void {
    if (start && end && end < start) {
      throw nphiesError(
        ErrorCode.BAD_REQUEST,
        NPHIES_REASON.COVERAGE_INVALID,
        'The period end is before its start.',
      );
    }
  }

  private async load(
    tenantId: string,
    customerId: string,
    coverageId: string,
  ): Promise<InsuranceCoverage> {
    const row =
      isUuid(customerId) && isUuid(coverageId)
        ? await this.dataSource
            .getRepository(InsuranceCoverage)
            .findOne({ where: { id: coverageId, customerId, tenantId } })
        : null;
    if (!row) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.COVERAGE_NOT_FOUND,
        'Coverage not found.',
      );
    }
    return row;
  }

  /** The customer must exist, be live, and belong to this tenant. */
  private async assertCustomer(
    tenantId: string,
    customerId: string,
  ): Promise<void> {
    if (!isUuid(customerId)) throw customerNotFound();
    const rows = await this.dataSource.query(
      `SELECT 1 FROM customers WHERE id = $1 AND "tenantId" = $2 AND deleted_at IS NULL`,
      [customerId, tenantId],
    );
    if (rows.length === 0) throw customerNotFound();
  }

  private async assertPayer(payerId: string): Promise<void> {
    const rows = isUuid(payerId)
      ? await this.dataSource.query(
          `SELECT 1 FROM nphies_payers WHERE id = $1 AND is_active = true`,
          [payerId],
        )
      : [];
    if (rows.length === 0) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.PAYER_NOT_FOUND,
        'Payer not found.',
      );
    }
  }
}
