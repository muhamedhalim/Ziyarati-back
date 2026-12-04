import type { EntityManager } from 'typeorm';

import { ZatcaDocument } from '../../../entities/Zatca/ZatcaDocument';
import {
  enqueueZatcaSubmit,
  recordDocumentEvent,
} from './zatca-document.hooks';

/**
 * Moves the credit notes waiting on an invoice's document, in the transaction that settled it:
 * filed once the invoice is `REPORTED`, dropped if the invoice never reached ZATCA.
 */
export async function settleDependents(
  manager: EntityManager,
  original: ZatcaDocument,
): Promise<void> {
  if (original.status !== 'REPORTED' && original.status !== 'CANCELLED') return;
  const waiting = await manager.getRepository(ZatcaDocument).find({
    where: {
      tenantId: original.tenantId,
      depends_on_document_id: original.id,
      status: 'WAITING_DEPENDENCY',
    },
  });
  for (const note of waiting) await settleDependent(manager, note, original);
}

/** Returns false when the invoice's document is not settled yet. */
export async function settleDependent(
  manager: EntityManager,
  note: ZatcaDocument,
  original: ZatcaDocument,
): Promise<boolean> {
  const released = original.status === 'REPORTED';
  if (
    !released &&
    original.status !== 'CANCELLED' &&
    original.status !== 'NOT_REQUIRED'
  ) {
    return false;
  }
  const to = released ? 'PENDING' : 'CANCELLED';
  const reason = released ? null : 'ORIGINAL_NOT_FILED';
  const updated = await manager.getRepository(ZatcaDocument).update(
    { id: note.id, tenantId: note.tenantId, status: 'WAITING_DEPENDENCY' },
    {
      status: to,
      status_reason: reason,
      retry_count: 0,
      next_attempt_at: released ? new Date() : null,
      // The seller identity the invoice was filed with.
      ...(released ? { profile_version_id: original.profile_version_id } : {}),
    },
  );
  if (!updated.affected) return true;
  await recordDocumentEvent(manager, {
    tenantId: note.tenantId,
    documentId: note.id,
    from: 'WAITING_DEPENDENCY',
    to,
    reason: reason ?? 'ORIGINAL_REPORTED',
    attemptNo: note.attempt_count,
  });
  if (released) {
    await enqueueZatcaSubmit(manager, note.tenantId, note.id, 'released');
  }
  return true;
}
