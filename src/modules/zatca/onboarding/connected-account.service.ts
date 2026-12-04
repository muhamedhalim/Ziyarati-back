import { Injectable, Logger } from '@nestjs/common';
import { DataSource, Not, QueryFailedError } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { isUniqueViolation } from '../../../common/errors/typeorm-error.mapper';
import { TenantTaxProfile } from '../../../entities/Payments/TenantTaxProfile';
import { ZatcaConnectedAccount } from '../../../entities/Zatca/ZatcaConnectedAccount';
import {
  LIVE_DEVICE_STATUSES,
  ZatcaDevice,
} from '../../../entities/Zatca/ZatcaDevice';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { WafeqZatcaClient } from '../wafeq/wafeq-zatca.client';
import type {
  WafeqConnectedAccount,
  WafeqConnectedAccountInput,
  WafeqResponse,
} from '../wafeq/wafeq-zatca.types';
import { ZatcaConfig } from '../zatca.config';
import {
  ZatcaEligibilityService,
  type Onboardable,
} from './zatca-eligibility.service';
import { failureCode, refuse } from './zatca-refusal';

export const ZATCA_ACCOUNT_AUDIT_ACTION = 'zatca.account.connected';

const PAGE_SIZE = 100;
/** Beyond this the lookup is treated as failed: creating without having seen everything is unsafe. */
const MAX_PAGES = 100;

/**
 * Creates (or finds again) the clinic's Wafeq Connected Account.
 *
 * Intent first: the row is committed as CREATING before the provider is called, and every attempt
 * LOOKS THE TAXPAYER UP before creating, so an interrupted or unanswered create is adopted instead
 * of duplicated. An account already linked to another clinic is never adopted: acting on it would
 * file documents as someone else.
 */
@Injectable()
export class ConnectedAccountService {
  private readonly logger = new Logger(ConnectedAccountService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly eligibility: ZatcaEligibilityService,
    private readonly client: WafeqZatcaClient,
    private readonly config: ZatcaConfig,
    private readonly activity: ActivityAuditService,
  ) {}

  async connect(
    tenantId: string,
    actorUserId: string,
  ): Promise<ZatcaConnectedAccount> {
    const target = await this.eligibility.require(tenantId);
    const { account, claimed } = await this.claim(
      tenantId,
      actorUserId,
      target,
    );
    if (!claimed) return account;

    await this.provision(account, target);
    const settled = await this.dataSource
      .getRepository(ZatcaConnectedAccount)
      .findOneByOrFail({ id: account.id, tenantId });
    if (settled.status === 'ACTIVE') {
      await this.activity.record({
        tenantId,
        actorUserId,
        action: ZATCA_ACCOUNT_AUDIT_ACTION,
        entityType: 'zatca_connected_account',
        entityId: settled.id,
        after: { environment: settled.environment, status: settled.status },
      });
    }
    return settled;
  }

  /** Takes the right to call the provider for this clinic and environment, one request at a time. */
  private claim(
    tenantId: string,
    actorUserId: string,
    { environment, version }: Onboardable,
  ): Promise<{ account: ZatcaConnectedAccount; claimed: boolean }> {
    return this.dataSource.transaction(async (manager) => {
      await manager.getRepository(TenantTaxProfile).findOneOrFail({
        where: { tenantId },
        lock: { mode: 'pessimistic_write' },
      });
      const accounts = manager.getRepository(ZatcaConnectedAccount);
      const current = await accounts.findOne({
        where: { tenantId, environment, status: Not('ARCHIVED') },
      });
      if (current && current.vat_number === version.vat_number) {
        if (current.status === 'ACTIVE' || current.status === 'NEEDS_REVIEW') {
          return { account: current, claimed: false };
        }
        if (current.status === 'CREATING' && this.inFlight(current)) {
          throw refuse(
            'ZATCA_IN_PROGRESS',
            'The account is being connected; try again in a minute',
            ErrorCode.CONFLICT,
          );
        }
        await accounts.update(
          { id: current.id },
          {
            status: 'CREATING',
            failure_code: null,
            attempt_started_at: new Date(),
          },
        );
        return {
          account: { ...current, status: 'CREATING' },
          claimed: true,
        };
      }
      if (current) {
        // The profile's VAT number changed since the account was made.
        if (environment === 'production') {
          throw refuse(
            'ZATCA_VAT_CHANGED',
            'The VAT number differs from the connected production account; contact support',
            ErrorCode.CONFLICT,
          );
        }
        const live = await manager.getRepository(ZatcaDevice).count({
          where: LIVE_DEVICE_STATUSES.map((status) => ({
            tenantId,
            connected_account_id: current.id,
            status,
          })),
        });
        if (live > 0) {
          throw refuse(
            'ZATCA_REVOKE_DEVICES_FIRST',
            'Revoke the devices of the previous VAT number first',
            ErrorCode.CONFLICT,
          );
        }
        await accounts.update({ id: current.id }, { status: 'ARCHIVED' });
      }
      const account = await accounts.save(
        accounts.create({
          tenantId,
          environment,
          status: 'CREATING',
          vat_number: version.vat_number,
          attempt_started_at: new Date(),
          created_by_user_id: actorUserId,
        }),
      );
      return { account, claimed: true };
    });
  }

  private inFlight(account: ZatcaConnectedAccount): boolean {
    // An unanswered create may still be running at the provider, so it waits too.
    return (
      Date.now() - account.attempt_started_at.getTime() <
      2 * this.config.timeoutMs
    );
  }

  private async provision(
    account: ZatcaConnectedAccount,
    { environment, version }: Onboardable,
  ): Promise<void> {
    const context = { environment };
    const found = await this.findByVat(context, account.vat_number);
    if (!found.ok) return this.settle(account, 'FAILED', found.code);

    if (found.matches.length > 0) {
      const free: WafeqConnectedAccount[] = [];
      for (const match of found.matches) {
        if (!(await this.linkedElsewhere(account, match.id))) free.push(match);
      }
      if (free.length === 1) return this.adopt(account, free[0].id);
      return this.settle(
        account,
        'NEEDS_REVIEW',
        free.length === 0 ? 'ACCOUNT_LINKED_ELSEWHERE' : 'ACCOUNT_AMBIGUOUS',
      );
    }

    const input: WafeqConnectedAccountInput = {
      name: version.legal_name_ar!,
      address: [
        `${version.building_number} ${version.street}`,
        version.additional_street,
        version.district,
        version.postal_code,
      ]
        .filter(Boolean)
        .join(', '),
      city: version.city!,
      country: version.country_code,
      business_category: version.business_category!,
      tax_registration_number: account.vat_number,
    };
    const created = await this.client.createConnectedAccount(context, input);
    if (created.ok && created.data?.id) {
      return this.adopt(account, created.data.id);
    }
    // Unknown outcome stays CREATING: the next attempt lists first and adopts what is there.
    return this.settle(
      account,
      created.outcomeUnknown ? 'CREATING' : 'FAILED',
      created.ok ? 'UNREADABLE_RESPONSE' : failureCode(created),
    );
  }

  private async findByVat(
    context: { environment: ZatcaConnectedAccount['environment'] },
    vatNumber: string,
  ): Promise<
    { ok: true; matches: WafeqConnectedAccount[] } | { ok: false; code: string }
  > {
    const matches: WafeqConnectedAccount[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response: WafeqResponse<{
        next: string | null;
        results: WafeqConnectedAccount[];
      }> = await this.client.listConnectedAccounts(context, {
        page,
        pageSize: PAGE_SIZE,
      });
      if (!response.ok || !Array.isArray(response.data?.results)) {
        return { ok: false, code: failureCode(response) };
      }
      matches.push(
        ...response.data.results.filter(
          (a) => a.tax_registration_number === vatNumber,
        ),
      );
      if (!response.data.next) return { ok: true, matches };
    }
    return { ok: false, code: 'LOOKUP_TOO_LARGE' };
  }

  /** Deliberately across ALL clinics, archived rows included. */
  private async linkedElsewhere(
    account: ZatcaConnectedAccount,
    providerId: string,
  ): Promise<boolean> {
    return this.dataSource.getRepository(ZatcaConnectedAccount).exists({
      where: {
        environment: account.environment,
        wafeq_account_id: providerId,
        tenantId: Not(account.tenantId),
      },
    });
  }

  private async adopt(
    account: ZatcaConnectedAccount,
    providerId: string,
  ): Promise<void> {
    try {
      await this.dataSource.getRepository(ZatcaConnectedAccount).update(
        { id: account.id, tenantId: account.tenantId, status: 'CREATING' },
        {
          status: 'ACTIVE',
          wafeq_account_id: providerId,
          failure_code: null,
          last_synced_at: new Date(),
        },
      );
    } catch (err) {
      // Another clinic adopted the same account between our check and this write.
      if (!(err instanceof QueryFailedError) || !isUniqueViolation(err)) {
        throw err;
      }
      await this.settle(account, 'NEEDS_REVIEW', 'ACCOUNT_LINKED_ELSEWHERE');
    }
  }

  private async settle(
    account: ZatcaConnectedAccount,
    status: ZatcaConnectedAccount['status'],
    code: string,
  ): Promise<void> {
    if (status === 'NEEDS_REVIEW') {
      this.logger.warn(
        `[zatca] connected account needs platform review (tenant=${account.tenantId}, account=${account.id}, ${code})`,
      );
    }
    await this.dataSource
      .getRepository(ZatcaConnectedAccount)
      .update(
        { id: account.id, tenantId: account.tenantId, status: 'CREATING' },
        { status, failure_code: code },
      );
  }
}
