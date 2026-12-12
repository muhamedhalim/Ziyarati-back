import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Invoice } from '../../entities/Payments/Invoice';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { InvoiceSource, InvoiceStatus } from '../../entities/enums';
import { loadInvoiceView } from './invoice-view';
import { loadDocumentTax } from './invoice-document-tax';
import {
  loadInvoicePrintState,
  mayBeOwedToZatca,
} from '../zatca/documents/zatca-print-state';
import { AppError, ErrorCode } from '../../common/errors';
import type { InvoiceDocumentData } from '../documents/templates/invoice.template';

import { InvoiceItemService } from './invoice-item.service';
import {
  legalNameFor,
  loadTaxIdentityAt,
  type LegalIdentitySource,
} from './legal-identity';
import { TenantTaxProfileVersion } from '../../entities/Payments/TenantTaxProfileVersion';

/**
 * Spec 014 (Clinic Platform Completion) — T091/T094 (US12, FR-I001, FR-I002,
 * FR-I007).
 *
 * Assembles `InvoiceDocumentData` for the invoice template — pure data
 * composition, no PDF rendering. Deliberately does NOT depend on
 * `DocumentRendererService` (worker-role-only, see its own docblock): this
 * service lives in `payments`, a module used by BOTH the API and worker
 * processes, so it must stay constructible in either. The actual render call
 * (`DocumentRendererService.render(new InvoiceTemplate(), data, locale)`)
 * happens only in `AnalyticsProcessor` (T095), the one place PDF rendering
 * is allowed to run.
 *
 * `Invoice.currency` is the ONLY identity field this service reads from a
 * value snapshotted at issue time (T092/T093, FR-I005) — the clinic's
 * name/legal name/registration number and the patient's name/contact are
 * read LIVE from `Tenant`/`Customer` (no snapshot column exists for them;
 * FR-I003's broader "reflects clinic/patient identity at issue time" claim
 * is therefore only partially satisfied — see the spec-014 execution report
 * for this documented gap). A VAT invoice (spec 021) is the exception: its
 * seller identity, buyer and figures all come from what was frozen at issue.
 *
 * Settings audit T-09: the legal name and commercial registration number come
 * from the Tax Profile — the version the invoice was issued under, or for a
 * non-VAT invoice the newest version saved at or before its issue time. Only
 * when that version does not fill a field does the Profile value print.
 */
@Injectable()
export class InvoiceDocumentService {
  constructor(
    @InjectRepository(Invoice)
    private readonly invoices: Repository<Invoice>,
    @InjectRepository(TenantSetting)
    private readonly tenantSettings: Repository<TenantSetting>,
    private readonly itemsService: InvoiceItemService,
  ) {}

  /** The clinic's own document locale (FR-I011) — never a caller-supplied value. */
  async localeFor(tenantId: string): Promise<'ar' | 'en'> {
    const settings = await this.tenantSettings.findOne({
      where: { tenant: { id: tenantId } },
    });
    return settings?.default_language === 'en' ? 'en' : 'ar';
  }

  /** Throws NOT_FOUND (cross-tenant-indistinguishable, FR-I008) or 409 for a DRAFT invoice (FR-I007). */
  async buildDocumentData(
    tenantId: string,
    invoiceId: string,
  ): Promise<InvoiceDocumentData> {
    const invoice = await this.invoices.findOne({
      where: { id: invoiceId, tenant: { id: tenantId } },
      relations: { tenant: true, customer: true },
    });
    if (!invoice) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Invoice not found' });
    }
    if (invoice.status === InvoiceStatus.DRAFT) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A draft invoice cannot be rendered as a document',
      });
    }

    const listed = await this.itemsService.listForInvoice(tenantId, invoiceId);
    // VAT invoices have a stored line order, and their figures are matched to it.
    const items = invoice.tax_profile_version_id
      ? [...listed].sort((a, b) => (a.line_no ?? 0) - (b.line_no ?? 0))
      : listed;
    const zatca = mayBeOwedToZatca(invoice)
      ? await loadInvoicePrintState(this.invoices.manager, tenantId, invoiceId)
      : null;
    const tax = await loadDocumentTax(
      this.invoices.manager,
      invoice,
      items,
      zatca?.qrCodeData ? zatca.profileVersionId : null,
    );

    // A visit / online invoice also prints its branch, doctor, discount and how
    // much has been paid — all read from the stored invoice, never recomputed.
    const view =
      invoice.source === InvoiceSource.MANUAL
        ? null
        : await loadInvoiceView(this.invoices.manager, tenantId, invoiceId);
    const identity = await this.legalIdentityAtIssue(tenantId, invoice);
    const locale = await this.localeFor(tenantId);

    return {
      visit: view
        ? {
            branchName: view.branch.name,
            branchPhone: view.branch.phone,
            doctorName: view.doctor.name,
            subtotal: view.subtotal,
            discount: view.discount,
            paid: view.paid,
            balanceDue: view.balanceDue,
            paymentStatus: view.paymentStatus,
            paymentMethods: [...new Set(view.payments.map((p) => p.method))],
          }
        : null,
      clinic: {
        name: invoice.tenant.name,
        legalName:
          legalNameFor(identity, locale) ?? invoice.tenant.legal_name ?? null,
        registrationNumber:
          identity?.cr_number?.trim() ||
          invoice.tenant.commercial_registration_number ||
          null,
        contactEmail: invoice.tenant.contact_email,
        contactPhone: invoice.tenant.contact_phone,
      },
      ...(tax ? { tax } : {}),
      ...(zatca
        ? {
            zatca: {
              printable: zatca.printable,
              qrCodeData: zatca.qrCodeData,
              issuedAt: zatca.issuedAt?.toISOString() ?? null,
              creditNotes: zatca.creditNotes,
            },
          }
        : {}),
      patient: invoice.customer
        ? {
            name: tax ? tax.buyerName : invoice.customer.full_name,
            phone: invoice.customer.phone,
            email: invoice.customer.email,
          }
        : null,
      invoiceNumber: invoice.invoice_number,
      issuedAt: (invoice.issued_at ?? invoice.created_at).toISOString(),
      currency: invoice.currency,
      status: invoice.status,
      items: items.map((item) => ({
        description: item.description,
        quantity: item.quantity,
        unitPrice: Number(item.unit_price),
        lineTotal: Number(item.total_price),
      })),
      total: Number(invoice.total_amount),
    };
  }

  /** The Tax Profile version in force when the invoice was issued (T-09). */
  private async legalIdentityAtIssue(
    tenantId: string,
    invoice: Invoice,
  ): Promise<LegalIdentitySource | null> {
    const manager = this.invoices.manager;
    if (invoice.tax_profile_version_id) {
      return manager.getRepository(TenantTaxProfileVersion).findOne({
        where: { id: invoice.tax_profile_version_id, tenantId },
        select: {
          id: true,
          legal_name_ar: true,
          legal_name_en: true,
          cr_number: true,
        },
      });
    }
    return loadTaxIdentityAt(
      manager,
      tenantId,
      invoice.issued_at ?? invoice.created_at,
    );
  }

  /**
   * T095 — persists a successful render. Guarded on `documentVersion >=
   * document_rendered_version`: a redelivered/stale job for an OLDER
   * version must never regress an already-rendered NEWER one (the version
   * that "wins" a race is whichever is highest, not whichever writes last).
   */
  async markRendered(
    tenantId: string,
    invoiceId: string,
    documentVersion: number,
    documentKey: string,
    format?: 'receipt',
  ): Promise<void> {
    const notNewer =
      format === 'receipt'
        ? '(receipt_rendered_version IS NULL OR receipt_rendered_version <= :documentVersion)'
        : '(document_rendered_version IS NULL OR document_rendered_version <= :documentVersion)';
    await this.invoices
      .createQueryBuilder()
      .update(Invoice)
      .set(
        format === 'receipt'
          ? {
              receipt_key: documentKey,
              receipt_rendered_version: documentVersion,
            }
          : {
              document_key: documentKey,
              document_rendered_version: documentVersion,
            },
      )
      .where('id = :invoiceId AND "tenantId" = :tenantId', {
        invoiceId,
        tenantId,
      })
      .andWhere(notNewer, {
        documentVersion,
      })
      .execute();
  }
}
