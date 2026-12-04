import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';

import { isUniqueViolation } from '../../../common/errors/typeorm-error.mapper';
import { ZatcaConnectedAccount } from '../../../entities/Zatca/ZatcaConnectedAccount';
import { ZatcaDevice } from '../../../entities/Zatca/ZatcaDevice';
import { releaseWaitingDocuments } from '../documents/zatca-document.release';
import { WafeqZatcaClient } from '../wafeq/wafeq-zatca.client';
import type {
  WafeqAccountContext,
  WafeqDevice,
} from '../wafeq/wafeq-zatca.types';
import { ZatcaConfig } from '../zatca.config';

const PAGE_SIZE = 100;
const MAX_PAGES = 20;

/**
 * Settles what a registration left open: records an activation, or finds out at the provider what
 * became of a request that was never answered. The device is found by its deterministic
 * `common_name`, compared EXACTLY (the provider's keyword search matches parts of names).
 */
@Injectable()
export class DeviceRecoveryService {
  private readonly logger = new Logger(DeviceRecoveryService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly client: WafeqZatcaClient,
    private readonly config: ZatcaConfig,
  ) {}

  /** The headers of every call about this device: its own clinic's account, never the caller's. */
  async contextFor(device: ZatcaDevice): Promise<WafeqAccountContext> {
    const account = await this.dataSource
      .getRepository(ZatcaConnectedAccount)
      .findOneByOrFail({
        id: device.connected_account_id,
        tenantId: device.tenantId,
        environment: device.environment,
      });
    return {
      environment: device.environment,
      connectedAccountId: account.wafeq_account_id!,
      branch: device.branch_label ?? undefined,
    };
  }

  /** Still within the time the original request may be running or not yet listed. */
  inFlight(device: ZatcaDevice): boolean {
    return (
      Date.now() - device.attempt_started_at.getTime() <
      2 * this.config.registerTimeoutMs
    );
  }

  async recover(device: ZatcaDevice): Promise<void> {
    if (device.status !== 'UNKNOWN' && device.status !== 'REGISTERING') return;
    // A request that is still running settles itself.
    if (device.status === 'REGISTERING' && this.inFlight(device)) return;

    const found = await this.findByName(device);
    if (!found.ok) return;
    const match = found.device;
    if (match?.status === 'active') return this.activate(device, match.id);
    if (match?.status === 'failed' || match?.status === 'revoked') {
      return this.close(device, 'FAILED', 'REGISTRATION_FAILED');
    }
    if (match) return this.close(device, 'UNKNOWN', 'PENDING_AT_PROVIDER');
    if (!this.inFlight(device)) {
      return this.close(device, 'FAILED', 'NOT_AT_PROVIDER');
    }
  }

  /**
   * Records an active device. In production the one-time password has just proved control of the
   * taxpayer, so this is where one VAT number is held to one clinic.
   */
  async activate(device: ZatcaDevice, providerId: string): Promise<void> {
    let vatTaken = false;
    try {
      await this.dataSource.transaction(async (manager) => {
        const account = await manager
          .getRepository(ZatcaConnectedAccount)
          .findOneByOrFail({
            id: device.connected_account_id,
            tenantId: device.tenantId,
          });
        if (device.environment === 'production') {
          await manager.query(
            `SELECT pg_advisory_xact_lock(hashtext('zatca-vat:' || $1))`,
            [account.vat_number],
          );
          vatTaken = await this.vatHeldElsewhere(
            device.tenantId,
            account.vat_number,
            manager,
          );
          if (vatTaken) return;
        }
        const updated = await manager.getRepository(ZatcaDevice).update(
          {
            id: device.id,
            tenantId: device.tenantId,
            status: In(['REGISTERING', 'UNKNOWN']),
          },
          {
            status: 'ACTIVE',
            wafeq_device_id: providerId,
            failure_code: null,
            registered_at: new Date(),
          },
        );
        if (!updated.affected) return;
        // On a deployment that can file for real, simulation never receives real invoices.
        if (
          device.environment === 'production' ||
          this.config.mode === 'simulation'
        ) {
          await manager.query(
            `UPDATE "zatca_connected_accounts"
                SET "reporting_started_at" = COALESCE("reporting_started_at", now()), "updated_at" = now()
              WHERE "id" = $1 AND "tenantId" = $2`,
            [account.id, device.tenantId],
          );
        }
        await releaseWaitingDocuments(manager, device);
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      return this.close(device, 'FAILED', 'DEVICE_LINKED_ELSEWHERE');
    }
    if (vatTaken) {
      this.logger.warn(
        `[zatca] production VAT number already held by another clinic (tenant=${device.tenantId}, device=${device.id})`,
      );
      await this.client.revokeDevice(await this.contextFor(device), providerId);
      await this.close(device, 'FAILED', 'VAT_IN_USE');
    }
  }

  /** Whether another clinic has an active production device for this VAT number. */
  async vatHeldElsewhere(
    tenantId: string,
    vatNumber: string,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<boolean> {
    const rows: unknown[] = await manager.query(
      `SELECT 1 FROM "zatca_devices" d
         JOIN "zatca_connected_accounts" a ON a."id" = d."connected_account_id"
        WHERE d."environment" = 'production' AND d."status" = 'ACTIVE'
          AND a."vat_number" = $1 AND d."tenantId" <> $2
        LIMIT 1`,
      [vatNumber, tenantId],
    );
    return rows.length > 0;
  }

  async close(
    device: ZatcaDevice,
    status: 'FAILED' | 'UNKNOWN',
    code: string,
  ): Promise<void> {
    await this.dataSource.getRepository(ZatcaDevice).update(
      {
        id: device.id,
        tenantId: device.tenantId,
        status: In(['REGISTERING', 'UNKNOWN']),
      },
      { status, failure_code: code },
    );
  }

  private async findByName(
    device: ZatcaDevice,
  ): Promise<{ ok: true; device?: WafeqDevice } | { ok: false }> {
    const context = await this.contextFor(device);
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await this.client.listDevices(context, {
        keyword: device.common_name,
        page,
        pageSize: PAGE_SIZE,
      });
      if (!response.ok || !Array.isArray(response.data?.results)) {
        return { ok: false };
      }
      const match = response.data.results.find(
        (d) => d.common_name === device.common_name,
      );
      if (match) return { ok: true, device: match };
      if (!response.data.next) return { ok: true };
    }
    return { ok: false };
  }
}
