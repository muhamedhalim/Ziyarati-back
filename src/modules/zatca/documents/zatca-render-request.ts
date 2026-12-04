import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';

import { OutboxJob } from '../../../entities/Campaigns/OutboxJob';
import type { ZatcaDocument } from '../../../entities/Zatca/ZatcaDocument';
import { JOB, QUEUE } from '../../../queue/queue.constants';
import { bumpInvoiceDocumentVersion } from '../../payments/invoice-collection';
import { ZATCA_JOB_OPTS } from './zatca-document.hooks';

/**
 * A QR arrived, in the transaction that stores it: the invoice's PDF is stale (it gains its code,
 * or names a new credit note), and a credit note can now be printed itself.
 */
export async function requestRenders(
  manager: EntityManager,
  document: ZatcaDocument,
): Promise<void> {
  const { tenantId, invoice_id: invoiceId } = document;
  const documentVersion = await bumpInvoiceDocumentVersion(
    manager,
    tenantId,
    invoiceId,
  );
  await enqueue(
    manager,
    JOB.ANALYTICS_INVOICE_DOCUMENT,
    `invoice-document-${invoiceId}-${documentVersion}`,
    { tenantId, invoiceId, documentVersion },
  );
  if (document.document_type === 'SIMPLIFIED_CREDIT_NOTE') {
    await enqueue(
      manager,
      JOB.ANALYTICS_CREDIT_NOTE_DOCUMENT,
      `credit-note-document-${document.id}-${randomUUID().slice(0, 8)}`,
      { tenantId, documentId: document.id },
    );
  }
}

async function enqueue(
  manager: EntityManager,
  jobName: string,
  dedupeKey: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await manager
    .createQueryBuilder()
    .insert()
    .into(OutboxJob)
    .values({
      queue: QUEUE.ANALYTICS,
      job_name: jobName,
      dedupe_key: dedupeKey,
      payload,
      opts: { ...ZATCA_JOB_OPTS },
    } as never)
    .orIgnore()
    .execute();
}
