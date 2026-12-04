import type { EntityManager } from 'typeorm';

import { ZatcaDocument } from '../../../entities/Zatca/ZatcaDocument';
import type { ZatcaDevice } from '../../../entities/Zatca/ZatcaDevice';
import {
  enqueueZatcaSubmit,
  recordDocumentEvent,
} from './zatca-document.hooks';

/**
 * A device became active: the documents waiting for one go back to the queue, in the activation
 * transaction. One that belongs to another branch simply finds no device again and waits.
 */
export async function releaseWaitingDocuments(
  manager: EntityManager,
  device: ZatcaDevice,
): Promise<void> {
  const documents = manager.getRepository(ZatcaDocument);
  const waiting = await documents.find({
    where: {
      tenantId: device.tenantId,
      environment: device.environment,
      status: 'AWAITING_DEVICE',
    },
    select: { id: true, attempt_count: true },
    order: { created_at: 'ASC' },
    take: 500,
  });
  for (const document of waiting) {
    const updated = await documents.update(
      { id: document.id, tenantId: device.tenantId, status: 'AWAITING_DEVICE' },
      {
        status: 'PENDING',
        status_reason: null,
        retry_count: 0,
        next_attempt_at: new Date(),
      },
    );
    if (!updated.affected) continue;
    await recordDocumentEvent(manager, {
      tenantId: device.tenantId,
      documentId: document.id,
      from: 'AWAITING_DEVICE',
      to: 'PENDING',
      reason: 'DEVICE_ACTIVATED',
      attemptNo: document.attempt_count,
    });
    await enqueueZatcaSubmit(
      manager,
      device.tenantId,
      document.id,
      `device-${device.id.slice(0, 8)}`,
    );
  }
}
