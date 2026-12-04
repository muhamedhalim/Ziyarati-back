import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { Invoice } from '../../entities/Payments/Invoice';
import {
  ZatcaDocument,
  type ZatcaDocumentStatus,
} from '../../entities/Zatca/ZatcaDocument';
import type { CreditNoteDocumentData } from '../documents/templates/credit-note.template';
import { hasPrintableQr } from '../zatca/documents/zatca-print-state';

import { InvoiceDocumentService } from './invoice-document.service';
import { loadSellerTax } from './invoice-document-tax';

export interface CreditNoteView {
  id: string;
  number: string;
  total: number;
  status: ZatcaDocumentStatus;
  createdAt: Date;
  printable: boolean;
}

export type CreditNoteDocumentState =
  | { state: 'ready'; documentKey: string }
  | { state: 'pending'; zatca?: { status: string; reason: string | null } };

/** Notes that neither are nor will be documents. */
const NOT_A_NOTE: ZatcaDocumentStatus[] = ['NOT_REQUIRED', 'CANCELLED'];

/**
 * The customer's copy of a credit note (spec 021): what it takes back is the figures frozen on the
 * note, the seller the identity it was filed with, the buyer the invoice's. Like the invoice, it is
 * printed only once ZATCA's QR code exists. Rendering itself happens in the worker.
 */
@Injectable()
export class CreditNoteDocumentService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly invoiceDocuments: InvoiceDocumentService,
  ) {}

  /** The caller has already established that the invoice is visible to the user. */
  async list(tenantId: string, invoiceId: string): Promise<CreditNoteView[]> {
    const notes = await this.dataSource.getRepository(ZatcaDocument).find({
      where: {
        tenantId,
        invoice_id: invoiceId,
        document_type: 'SIMPLIFIED_CREDIT_NOTE',
      },
      order: { created_at: 'ASC' },
    });
    return notes
      .filter((note) => !NOT_A_NOTE.includes(note.status))
      .map((note) => ({
        id: note.id,
        number: note.document_number,
        total: note.gross_minor / 100,
        status: note.status,
        createdAt: note.created_at,
        printable: hasPrintableQr(note),
      }));
  }

  async state(
    tenantId: string,
    invoiceId: string,
    noteId: string,
  ): Promise<CreditNoteDocumentState> {
    const note = await this.find(tenantId, noteId);
    if (!note || note.invoice_id !== invoiceId) throw notFound();
    if (!hasPrintableQr(note)) {
      return {
        state: 'pending',
        zatca: { status: note.status, reason: note.status_reason },
      };
    }
    return note.document_key
      ? { state: 'ready', documentKey: note.document_key }
      : { state: 'pending' };
  }

  /** Null while the note may not be printed. */
  async buildData(
    tenantId: string,
    noteId: string,
  ): Promise<{ data: CreditNoteDocumentData; qrCodeData: string } | null> {
    const note = await this.find(tenantId, noteId);
    if (!note) throw notFound();
    if (!hasPrintableQr(note) || !note.credit_figures) return null;
    const figures = note.credit_figures;
    const invoice = await this.invoiceDocuments.buildDocumentData(
      tenantId,
      note.invoice_id,
    );
    const row = await this.dataSource.getRepository(Invoice).findOneOrFail({
      where: { id: note.invoice_id, tenant: { id: tenantId } },
      select: { id: true, buyer_tax_snapshot: true },
      withDeleted: true,
    });
    const seller = await loadSellerTax(
      this.dataSource.manager,
      tenantId,
      note.profile_version_id,
    );
    const amount = (cents: number) => cents / 100;
    return {
      qrCodeData: note.qr_code_data!,
      data: {
        ...invoice,
        invoiceNumber: note.document_number,
        originalInvoiceNumber: note.reference_document_number!,
        reason: figures.reason,
        issuedAt: note.created_at.toISOString(),
        // The invoice's state is not the note's.
        status: '',
        visit: null,
        total: amount(figures.totalCents),
        items: figures.lines.map((line) => ({
          description: line.description,
          quantity: 1,
          unitPrice: amount(line.grossCents),
          lineTotal: amount(line.grossCents),
        })),
        tax: {
          ...seller,
          buyerName: row.buyer_tax_snapshot?.name ?? null,
          buyerIdentityNumber: row.buyer_tax_snapshot?.identityNumber ?? null,
          lines: figures.lines.map((line) => ({
            netAmount: amount(line.netCents),
            ratePercent: line.rateBp / 100,
            taxAmount: amount(line.taxCents),
            grossAmount: amount(line.grossCents),
            exemptionReason: line.exemptionReason,
          })),
          categories: figures.breakdown.map((category) => ({
            ratePercent: category.rateBp / 100,
            taxableAmount: amount(category.taxableCents),
            taxAmount: amount(category.taxCents),
          })),
          taxableAmount: amount(figures.taxableCents),
          taxAmount: amount(figures.taxCents),
          roundingAmount: amount(figures.roundingCents),
        },
        zatca: {
          printable: true,
          qrCodeData: note.qr_code_data,
          issuedAt: note.zatca_issue_datetime?.toISOString() ?? null,
        },
      },
    };
  }

  /** Kept only if the note still carries the QR that was printed. */
  async markRendered(
    tenantId: string,
    noteId: string,
    qrCodeData: string,
    documentKey: string,
  ): Promise<void> {
    await this.dataSource
      .getRepository(ZatcaDocument)
      .update(
        { id: noteId, tenantId, qr_code_data: qrCodeData },
        { document_key: documentKey },
      );
  }

  private find(tenantId: string, id: string): Promise<ZatcaDocument | null> {
    return this.dataSource.getRepository(ZatcaDocument).findOne({
      where: { id, tenantId, document_type: 'SIMPLIFIED_CREDIT_NOTE' },
    });
  }
}

function notFound(): AppError {
  return new AppError(ErrorCode.NOT_FOUND, {
    message: 'Credit note not found',
  });
}
