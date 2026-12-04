import { Logger } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

import { Invoice } from '../../entities/Payments/Invoice';
import { Customer } from '../../entities/CRM/Customer';
import { fromCents, toCents } from '../../common/utils/money.util';
import { computeInvoiceTax, type TaxTreatment } from './invoice-tax';

/**
 * Writes the VAT figures of a just-issued invoice (spec 021), inside the caller's transaction and
 * ONCE. A plain function like the rest of the issue path: it needs only the manager.
 *
 * It does nothing unless the clinic's switch is on, its current tax profile is VAT registered and
 * the invoice was issued on or after the effective date (Saudi calendar). The invoice total and
 * every payment figure are left exactly as they were.
 */

export const TAX_CURRENCY = 'SAR';
const TAX_TIMEZONE = 'Asia/Riyadh';

const logger = new Logger('InvoiceTax');

/** FROM/WHERE of "the tax profile version in force for the clinic `$1` at instant `<at>`". */
const activeProfileSql = (at: string) => `
  FROM "tenant_tax_profiles" p
  JOIN "tenant_tax_profile_versions" v
    ON v."id" = p."current_version_id" AND v."tenantId" = p."tenantId"
 WHERE p."tenantId" = $1 AND p."vat_invoicing_enabled" AND v."vat_registered"
   AND (${at} AT TIME ZONE '${TAX_TIMEZONE}')::date >= v."vat_effective_from"`;

export async function isVatInvoicingActive(
  manager: EntityManager,
  tenantId: string,
  at: Date,
): Promise<boolean> {
  const rows: unknown[] = await manager.query(
    `SELECT 1 ${activeProfileSql('$2::timestamptz')}`,
    [tenantId, at],
  );
  return rows.length > 0;
}

interface ItemRow {
  id: string;
  total_price: string;
  tax_treatment: TaxTreatment | null;
}

/** Returns true when VAT figures were written by this call. */
export async function applyInvoiceTax(
  manager: EntityManager,
  tenantId: string,
  invoiceId: string,
): Promise<boolean> {
  const [invoice]: Array<{
    version_id: string;
    total_amount: string;
    currency: string;
    customerId: string | null;
  }> = await manager.query(
    `SELECT v."id" AS version_id, i."total_amount", i."currency", i."customerId"
       FROM "invoices" i,
            LATERAL (SELECT v."id" ${activeProfileSql('i."issued_at"')}) v
      WHERE i."id" = $2 AND i."tenantId" = $1
        AND i."tax_profile_version_id" IS NULL AND i."issued_at" IS NOT NULL`,
    [tenantId, invoiceId],
  );
  if (!invoice) return false;
  if (invoice.currency !== TAX_CURRENCY) {
    // Never block a checkout over it; a hand-made invoice is refused earlier, at finalize.
    logger.warn(
      `Invoice ${invoiceId} is in ${invoice.currency}, not ${TAX_CURRENCY}: no VAT figures written`,
    );
    return false;
  }

  // `ctid` = insertion order for rows written by this or an earlier transaction and never updated.
  const items: ItemRow[] = await manager.query(
    `SELECT it."id", it."total_price", s."tax_treatment"
       FROM "invoice_items" it
       LEFT JOIN "services" s ON s."id" = it."serviceId" AND s."tenantId" = it."tenantId"
      WHERE it."invoiceId" = $1 AND it."tenantId" = $2
      ORDER BY it.ctid`,
    [invoiceId, tenantId],
  );

  const customer = invoice.customerId
    ? await manager.getRepository(Customer).findOne({
        where: { id: invoice.customerId, tenant: { id: tenantId } },
        select: {
          id: true,
          full_name: true,
          national_id: true,
          national_id_type: true,
        },
        withDeleted: true,
      })
    : null;
  const buyer = customer
    ? {
        name: customer.full_name ?? null,
        identityType: customer.national_id_type ?? null,
        identityNumber: customer.national_id ?? null,
      }
    : null;

  const totalCents = toCents(invoice.total_amount);
  const tax = computeInvoiceTax({
    totalCents,
    buyer,
    lines: items.map((item) => ({
      key: item.id,
      priceCents: toCents(item.total_price),
      // A line with no service (consultation, online payment, hand-made) is standard rated.
      treatment: item.tax_treatment ?? 'STANDARD',
    })),
  });

  for (const [index, line] of tax.lines.entries()) {
    await manager.query(
      `UPDATE "invoice_items"
          SET "line_no" = $3, "tax_category" = $4, "tax_rate_bp" = $5,
              "exemption_reason" = $6, "allocated_gross_amount" = $7,
              "net_amount" = $8, "tax_amount" = $9
        WHERE "id" = $1 AND "tenantId" = $2`,
      [
        line.key,
        tenantId,
        index + 1,
        line.category,
        line.rateBp,
        line.exemptionReason,
        fromCents(line.grossCents),
        fromCents(line.netCents),
        fromCents(line.taxCents),
      ],
    );
  }

  await manager.getRepository(Invoice).update(
    { id: invoiceId, tenant: { id: tenantId } },
    {
      tax_profile_version_id: invoice.version_id,
      taxable_amount: fromCents(tax.taxableCents),
      tax_total_amount: fromCents(tax.taxCents),
      payable_rounding_amount: fromCents(tax.payableRoundingCents),
      tax_breakdown: tax.breakdown,
      buyer_tax_snapshot: buyer && {
        name: buyer.name,
        identityType: tax.buyerIdentityRequired ? buyer.identityType : null,
        identityNumber: tax.buyerIdentityRequired ? buyer.identityNumber : null,
      },
    },
  );
  return true;
}
