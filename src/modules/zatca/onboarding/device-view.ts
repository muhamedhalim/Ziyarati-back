import type {
  ZatcaDevice,
  ZatcaDeviceStatus,
} from '../../../entities/Zatca/ZatcaDevice';

/** What the clinic sees of a device: never a provider identifier. */
export interface ZatcaDeviceView {
  id: string;
  environment: 'simulation' | 'production';
  branchId: string | null;
  branchName: string | null;
  commonName: string;
  status: ZatcaDeviceStatus;
  failureCode: string | null;
  createdAt: Date;
  registeredAt: Date | null;
  renewedAt: Date | null;
  revokedAt: Date | null;
}

export function toDeviceView(
  device: ZatcaDevice,
  branchNames: Map<string, string>,
): ZatcaDeviceView {
  return {
    id: device.id,
    environment: device.environment,
    branchId: device.branch_id,
    branchName: device.branch_id
      ? (branchNames.get(device.branch_id) ?? null)
      : null,
    commonName: device.common_name,
    status: device.status,
    failureCode: device.failure_code,
    createdAt: device.created_at,
    registeredAt: device.registered_at,
    renewedAt: device.renewed_at,
    revokedAt: device.revoked_at,
  };
}
