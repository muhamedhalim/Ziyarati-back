import type { EntityManager } from 'typeorm';

import { Invoice } from '../../entities/Payments/Invoice';
import type { InvoiceItem } from '../../entities/Payments/InvoiceItem';
import { TenantTaxProfileVersion } from '../../entities/Payments/TenantTaxProfileVersion';
import type { InvoiceDocumentTax } from '../documents/templates/invoice.template';

/** The stored VAT figures and frozen identities of a VAT invoice; null for any other invoice. */
export async function loadDocumentTax(
  manager: EntityManager,
  invoice: Invoice & { tenant: { id: string } },
  items: readonly InvoiceItem[],
  /** The seller identity the e-invoice was filed with, when a resubmit corrected it. */
  filedVersionId?: string | null,
): Promise<InvoiceDocumentTax | null> {
  if (!invoice.tax_profile_version_id) return null;
  const tenantId = invoice.tenant.id;
  const seller = await loadSellerTax(
    manager,
    tenantId,
    filedVersionId ?? invoice.tax_profile_version_id,
  );
  const withBuyer = await manager.getRepository(Invoice).findOne({
    where: { id: invoice.id, tenant: { id: tenantId } },
    select: { id: true, buyer_tax_snapshot: true },
  });
  const buyer = withBuyer?.buyer_tax_snapshot ?? null;
  return {
    ...seller,
    buyerName: buyer?.name ?? null,
    buyerIdentityNumber: buyer?.identityNumber ?? null,
    lines: items.map((item) => ({
      netAmount: Number(item.net_amount),
      ratePercent: Number(item.tax_rate_bp) / 100,
      taxAmount: Number(item.tax_amount),
      grossAmount: Number(item.allocated_gross_amount),
      exemptionReason: item.exemption_reason,
    })),
    categories: (invoice.tax_breakdown ?? []).map((category) => ({
      ratePercent: category.rateBp / 100,
      taxableAmount: category.taxableCents / 100,
      taxAmount: category.taxCents / 100,
    })),
    taxableAmount: Number(invoice.taxable_amount),
    taxAmount: Number(invoice.tax_total_amount),
    roundingAmount: Number(invoice.payable_rounding_amount),
  };
}

/** The seller block of one frozen tax profile version. */
export async function loadSellerTax(
  manager: EntityManager,
  tenantId: string,
  versionId: string,
): Promise<
  Pick<
    InvoiceDocumentTax,
    | 'sellerLegalNameAr'
    | 'sellerLegalNameEn'
    | 'vatNumber'
    | 'crNumber'
    | 'address'
  >
> {
  const version = await manager
    .getRepository(TenantTaxProfileVersion)
    .findOneOrFail({ where: { id: versionId, tenantId } });
  return {
    sellerLegalNameAr: version.legal_name_ar,
    sellerLegalNameEn: version.legal_name_en,
    vatNumber: version.vat_number as string,
    crNumber: version.cr_number,
    address: [
      version.building_number,
      version.street,
      version.additional_street,
      version.district,
      version.city,
      version.postal_code,
    ]
      .filter(Boolean)
      .join(', '),
  };
}
