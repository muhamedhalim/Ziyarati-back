import { Injectable } from '@nestjs/common';
import { DataSource, In, IsNull, MoreThan, Not } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { TenantTaxProfile } from '../../../entities/Payments/TenantTaxProfile';
import { Branch } from '../../../entities/SaaS-Core/Branch';
import { ZatcaConnectedAccount } from '../../../entities/Zatca/ZatcaConnectedAccount';
import {
  LIVE_DEVICE_STATUSES,
  ZatcaDevice,
} from '../../../entities/Zatca/ZatcaDevice';
import {
  IN_FLIGHT_DOCUMENT_STATUSES,
  ZatcaDocument,
} from '../../../entities/Zatca/ZatcaDocument';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { WafeqZatcaClient } from '../wafeq/wafeq-zatca.client';
import { DeviceRecoveryService } from './device-recovery.service';
import { toDeviceView, type ZatcaDeviceView } from './device-view';
import { ZatcaEligibilityService } from './zatca-eligibility.service';
import { failureCode, refuse } from './zatca-refusal';

export const ZATCA_DEVICE_AUDIT_ACTIONS = {
  registered: 'zatca.device.registered',
  renewed: 'zatca.device.renewed',
  revoked: 'zatca.device.revoked',
} as const;

/** Registrations one clinic may start per hour: each spends a one-time password. */
export const REGISTRATIONS_PER_HOUR = 10;

const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

/**
 * The clinic's ZATCA devices. The one-time password lives only in the request that carries it: it
 * is passed to the provider call and nowhere else — never a column, a log line, an audit entry, a
 * job or a response. Nothing here retries a registration.
 */
@Injectable()
export class DeviceService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly eligibility: ZatcaEligibilityService,
    private readonly recovery: DeviceRecoveryService,
    private readonly client: WafeqZatcaClient,
    private readonly activity: ActivityAuditService,
  ) {}

  async list(tenantId: string): Promise<ZatcaDeviceView[]> {
    const devices = await this.dataSource
      .getRepository(ZatcaDevice)
      .find({ where: { tenantId }, order: { created_at: 'DESC' }, take: 200 });
    const names = await this.branchNames(tenantId);
    return devices.map((d) => toDeviceView(d, names));
  }

  async register(
    tenantId: string,
    actorUserId: string,
    input: { branchId?: string | null; otp: string },
  ): Promise<ZatcaDeviceView> {
    const { environment, version } = await this.eligibility.require(tenantId);
    const account = await this.dataSource
      .getRepository(ZatcaConnectedAccount)
      .findOne({
        where: {
          tenantId,
          environment,
          status: 'ACTIVE',
          vat_number: version.vat_number,
        },
      });
    if (!account) {
      throw refuse(
        'ZATCA_ACCOUNT_REQUIRED',
        'Connect the e-invoicing account first',
      );
    }
    const branch = input.branchId
      ? await this.dataSource.getRepository(Branch).findOne({
          where: { id: input.branchId, tenant: { id: tenantId } },
        })
      : null;
    if (input.branchId && !branch) {
      throw refuse('BRANCH_NOT_FOUND', 'Branch not found', ErrorCode.NOT_FOUND);
    }
    if (
      environment === 'production' &&
      (await this.recovery.vatHeldElsewhere(tenantId, account.vat_number))
    ) {
      throw refuse(
        'ZATCA_VAT_IN_USE',
        'This VAT number is already in use; contact support',
        ErrorCode.CONFLICT,
      );
    }

    const device = await this.reserve(account, branch, actorUserId);
    const response = await this.client.registerDevice(
      await this.recovery.contextFor(device),
      { commonName: device.common_name, otp: input.otp },
    );
    if (response.ok && response.data?.id && response.data.status === 'active') {
      await this.recovery.activate(device, response.data.id);
    } else if (response.ok) {
      const failed = response.data?.status === 'failed';
      await this.recovery.close(
        device,
        failed ? 'FAILED' : 'UNKNOWN',
        failed ? 'REGISTRATION_FAILED' : 'PENDING_AT_PROVIDER',
      );
    } else {
      await this.recovery.close(
        device,
        response.outcomeUnknown ? 'UNKNOWN' : 'FAILED',
        failureCode(response),
      );
    }

    const settled = await this.find(tenantId, device.id);
    if (settled.status === 'ACTIVE') {
      await this.audit(settled, actorUserId, 'registered');
    }
    return this.view(settled);
  }

  async renew(
    tenantId: string,
    actorUserId: string,
    deviceId: string,
    otp: string,
  ): Promise<ZatcaDeviceView> {
    const device = await this.find(tenantId, deviceId);
    if (device.status !== 'ACTIVE') throw this.wrongState();
    const response = await this.client.renewDevice(
      await this.recovery.contextFor(device),
      device.wafeq_device_id!,
      otp,
    );
    await this.dataSource
      .getRepository(ZatcaDevice)
      .update(
        { id: device.id, tenantId, status: 'ACTIVE' },
        response.ok
          ? { renewed_at: new Date(), failure_code: null }
          : { failure_code: failureCode(response) },
      );
    const settled = await this.find(tenantId, deviceId);
    if (response.ok) await this.audit(settled, actorUserId, 'renewed');
    return this.view(settled);
  }

  /** Irreversible: a revoked device is replaced by a new registration with a new password. */
  async revoke(
    tenantId: string,
    actorUserId: string,
    deviceId: string,
    reason: string,
  ): Promise<ZatcaDeviceView> {
    const device = await this.find(tenantId, deviceId);
    if (device.status === 'REVOKED') return this.view(device);
    if (device.status !== 'ACTIVE' && device.status !== 'UNKNOWN') {
      throw this.wrongState();
    }
    if (!device.wafeq_device_id) {
      throw refuse(
        'ZATCA_REFRESH_FIRST',
        'Check this registration before revoking it',
        ErrorCode.CONFLICT,
      );
    }
    await this.assertNothingInFlight(device);
    const context = await this.recovery.contextFor(device);
    const response = await this.client.revokeDevice(
      context,
      device.wafeq_device_id,
    );
    let gone = response.ok || response.status === 404;
    if (!gone && response.outcomeUnknown) {
      const check = await this.client.getDevice(
        context,
        device.wafeq_device_id,
      );
      gone = check.ok && check.data?.status === 'revoked';
    }
    if (!gone) {
      throw refuse(
        'ZATCA_REVOKE_FAILED',
        'The device could not be revoked; try again later',
      );
    }
    await this.markRevoked(device, actorUserId, reason);
    const settled = await this.find(tenantId, deviceId);
    await this.audit(settled, actorUserId, 'revoked');
    return this.view(settled);
  }

  /** Asks the provider what became of a device, and records the answer. */
  async refresh(tenantId: string, deviceId: string): Promise<ZatcaDeviceView> {
    const device = await this.find(tenantId, deviceId);
    if (device.status === 'ACTIVE') {
      const check = await this.client.getDevice(
        await this.recovery.contextFor(device),
        device.wafeq_device_id!,
      );
      if (check.ok && check.data?.status === 'revoked') {
        await this.markRevoked(device, null, 'Revoked at the provider');
      }
    } else {
      await this.recovery.recover(device);
    }
    return this.view(await this.find(tenantId, deviceId));
  }

  /** A document the device sent and that is not settled yet may still need it. */
  private async assertNothingInFlight(device: ZatcaDevice): Promise<void> {
    const busy = await this.dataSource.getRepository(ZatcaDocument).exists({
      where: {
        tenantId: device.tenantId,
        device_id: device.id,
        status: In([...IN_FLIGHT_DOCUMENT_STATUSES]),
      },
    });
    if (busy) {
      throw refuse(
        'ZATCA_DEVICE_BUSY',
        'This device still has invoices being reported; try again when they are done',
        ErrorCode.CONFLICT,
      );
    }
  }

  /** Commits the intent before the provider is called; one live device per slot. */
  private reserve(
    account: ZatcaConnectedAccount,
    branch: Branch | null,
    actorUserId: string,
  ): Promise<ZatcaDevice> {
    const { tenantId, environment } = account;
    const branchId = branch?.id ?? null;
    return this.dataSource.transaction(async (manager) => {
      await manager.getRepository(TenantTaxProfile).findOneOrFail({
        where: { tenantId },
        lock: { mode: 'pessimistic_write' },
      });
      const devices = manager.getRepository(ZatcaDevice);
      const slot = { tenantId, environment, branch_id: branchId ?? IsNull() };
      const live = await devices.exists({
        where: LIVE_DEVICE_STATUSES.map((status) => ({ ...slot, status })),
      });
      if (live) {
        throw refuse(
          'ZATCA_DEVICE_EXISTS',
          'A device is already registered or being registered here',
          ErrorCode.CONFLICT,
        );
      }
      const recent = await devices.count({
        where: {
          tenantId,
          created_at: MoreThan(new Date(Date.now() - 3_600_000)),
        },
      });
      if (recent >= REGISTRATIONS_PER_HOUR) {
        throw refuse(
          'ZATCA_TOO_MANY_ATTEMPTS',
          'Too many registration attempts; try again later',
          ErrorCode.RATE_LIMITED,
        );
      }
      const sequence = (await devices.count({ where: slot })) + 1;
      return devices.save(
        devices.create({
          tenantId,
          environment,
          connected_account_id: account.id,
          branch_id: branchId,
          branch_label: branch ? branchLabel(branch) : null,
          common_name: commonName(tenantId, branchId, environment, sequence),
          status: 'REGISTERING',
          attempt_started_at: new Date(),
          created_by_user_id: actorUserId,
        }),
      );
    });
  }

  private async markRevoked(
    device: ZatcaDevice,
    actorUserId: string | null,
    reason: string,
  ): Promise<void> {
    await this.dataSource.getRepository(ZatcaDevice).update(
      { id: device.id, tenantId: device.tenantId, status: Not('REVOKED') },
      {
        status: 'REVOKED',
        failure_code: null,
        revoked_at: new Date(),
        revoked_by: actorUserId,
        revoke_reason: reason,
      },
    );
  }

  /** Another clinic's device is simply not found. */
  private async find(tenantId: string, id: string): Promise<ZatcaDevice> {
    const device = await this.dataSource
      .getRepository(ZatcaDevice)
      .findOne({ where: { id, tenantId } });
    if (!device) {
      throw refuse('DEVICE_NOT_FOUND', 'Device not found', ErrorCode.NOT_FOUND);
    }
    return device;
  }

  private wrongState() {
    return refuse(
      'ZATCA_DEVICE_STATE',
      'This device is not in a state that allows that',
      ErrorCode.CONFLICT,
    );
  }

  private async view(device: ZatcaDevice): Promise<ZatcaDeviceView> {
    return toDeviceView(device, await this.branchNames(device.tenantId));
  }

  private async branchNames(tenantId: string): Promise<Map<string, string>> {
    const branches = await this.dataSource
      .getRepository(Branch)
      .find({ where: { tenant: { id: tenantId } }, withDeleted: true });
    return new Map(branches.map((b) => [b.id, b.name]));
  }

  private audit(
    device: ZatcaDevice,
    actorUserId: string,
    event: keyof typeof ZATCA_DEVICE_AUDIT_ACTIONS,
  ): Promise<void> {
    return this.activity.record({
      tenantId: device.tenantId,
      actorUserId,
      branchId: device.branch_id ?? undefined,
      action: ZATCA_DEVICE_AUDIT_ACTIONS[event],
      entityType: 'zatca_device',
      entityId: device.id,
      after: { environment: device.environment, status: device.status },
    });
  }
}

/** `X-ZATCA-Branch` is an HTTP header, so an Arabic branch name cannot be sent. */
export function branchLabel(branch: { id: string; name: string }): string {
  const name = branch.name.trim();
  return PRINTABLE_ASCII.test(name)
    ? name.slice(0, 64)
    : `BR-${branch.id.slice(0, 8)}`;
}

/** Fixed width and deterministic: `ZT-<tenant8>-<branch8|DEFAULT0>-<S|P>-<seq4>`. */
export function commonName(
  tenantId: string,
  branchId: string | null,
  environment: 'simulation' | 'production',
  sequence: number,
): string {
  const short = (id: string) => id.replace(/-/g, '').slice(0, 8);
  return [
    'ZT',
    short(tenantId),
    branchId ? short(branchId) : 'DEFAULT0',
    environment === 'production' ? 'P' : 'S',
    String(sequence).padStart(4, '0'),
  ].join('-');
}
