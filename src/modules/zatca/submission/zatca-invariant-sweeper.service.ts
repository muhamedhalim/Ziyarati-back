import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

import {
  cancelDocumentsForVoid,
  OWED_INVOICE_FILTER,
  OWED_INVOICE_JOINS,
  recordInvoiceObligation,
  recordRefundZatcaEffect,
} from '../documents/zatca-document.hooks';

const BATCH = 100;
/** Older gaps are reported once by the overdue alert; the sweep stays cheap. */
const LOOKBACK_DAYS = 30;

/**
 * The invariant "every invoice that is owed to ZATCA has a document" (spec 021, plan §D.4). The
 * issue paths keep it; this finds any that slipped past — a new path, a manual fix — records them
 * and says so loudly. Invoices issued while the clinic's stage was off are not owed.
 */
@Injectable()
export class ZatcaInvariantSweeperService {
  private readonly logger = new Logger('ZatcaInvariantSweeper');

  constructor(private readonly dataSource: DataSource) {}

  /** `graceSeconds` leaves transactions that are still committing alone. */
  async repair(graceSeconds = 60): Promise<number> {
    const missing: Array<{ id: string; tenantId: string }> =
      await this.dataSource.query(
        `SELECT i."id", i."tenantId"
           FROM "invoices" i ${OWED_INVOICE_JOINS}
          WHERE ${OWED_INVOICE_FILTER}
            AND i."issued_at" >= COALESCE(p."zatca_stage_changed_at", i."issued_at")
            AND i."issued_at" > now() - make_interval(days => $1)
            AND i."issued_at" <= now() - make_interval(secs => $2)
            AND NOT EXISTS (
                  SELECT 1 FROM "zatca_documents" d
                   WHERE d."tenantId" = i."tenantId" AND d."environment" = a."environment"
                     AND d."source_type" = 'INVOICE' AND d."source_id" = i."id")
          ORDER BY i."issued_at"
          LIMIT ${BATCH}`,
        [LOOKBACK_DAYS, graceSeconds],
      );
    let repaired = 0;
    for (const invoice of missing) {
      try {
        const created = await this.dataSource.transaction((manager) =>
          recordInvoiceObligation(manager, invoice.tenantId, invoice.id),
        );
        if (!created) continue;
        repaired += 1;
        this.logger.error(
          `[zatca] ZATCA_MISSING_OBLIGATION repaired invoice=${invoice.id} tenant=${invoice.tenantId}`,
        );
      } catch (err) {
        this.logger.error(
          `[zatca] could not record the obligation of invoice=${invoice.id}: ${(err as Error)?.name}`,
        );
      }
    }
    return repaired + (await this.repairCreditNotes(graceSeconds));
  }

  /** The same invariant for sales taken back: a refund, or a void of a filed invoice. */
  private async repairCreditNotes(graceSeconds: number): Promise<number> {
    const missing: Array<{
      tenantId: string;
      refund_id: string | null;
      invoice_id: string;
    }> = await this.dataSource.query(
      `(SELECT d."tenantId", r."id" AS refund_id, d."invoice_id"
          FROM "zatca_documents" d
          JOIN "payments" p ON p."invoiceId" = d."invoice_id" AND p."tenantId" = d."tenantId"
          JOIN "refunds" r ON r."paymentId" = p."id" AND r."tenantId" = d."tenantId"
         WHERE d."source_type" = 'INVOICE' AND d."status" NOT IN ('NOT_REQUIRED', 'CANCELLED')
           AND r."status" = 'SUCCEEDED' AND r."invoice_effect" IS DISTINCT FROM 'RETURN'
           AND r."completed_at" > now() - make_interval(days => $1)
           AND r."completed_at" <= now() - make_interval(secs => $2)
           AND NOT EXISTS (SELECT 1 FROM "zatca_documents" n
                            WHERE n."tenantId" = d."tenantId" AND n."environment" = d."environment"
                              AND n."source_type" = 'REFUND' AND n."source_id" = r."id")
         LIMIT ${BATCH})
       UNION ALL
       (SELECT d."tenantId", NULL, d."invoice_id"
          FROM "zatca_documents" d
          JOIN "invoices" i ON i."id" = d."invoice_id" AND i."tenantId" = d."tenantId"
         WHERE d."source_type" = 'INVOICE' AND d."status" = 'REPORTED' AND i."status" = 'VOID'
           AND i."voided_at" > now() - make_interval(days => $1)
           AND i."voided_at" <= now() - make_interval(secs => $2)
           AND NOT EXISTS (SELECT 1 FROM "zatca_documents" n
                            WHERE n."tenantId" = d."tenantId" AND n."environment" = d."environment"
                              AND n."source_type" = 'VOID' AND n."source_id" = i."id")
         LIMIT ${BATCH})`,
      [LOOKBACK_DAYS, graceSeconds],
    );
    let repaired = 0;
    for (const gap of missing) {
      const what = gap.refund_id
        ? `refund=${gap.refund_id}`
        : `void of invoice=${gap.invoice_id}`;
      try {
        await this.dataSource.transaction((manager) =>
          gap.refund_id
            ? recordRefundZatcaEffect(manager, gap.tenantId, gap.refund_id)
            : cancelDocumentsForVoid(
                manager,
                gap.tenantId,
                gap.invoice_id,
                null,
              ),
        );
        repaired += 1;
        this.logger.error(
          `[zatca] ZATCA_MISSING_CREDIT_NOTE repaired ${what} tenant=${gap.tenantId}`,
        );
      } catch (err) {
        this.logger.error(
          `[zatca] could not record the credit note of ${what}: ${(err as Error)?.name}`,
        );
      }
    }
    return repaired;
  }
}
