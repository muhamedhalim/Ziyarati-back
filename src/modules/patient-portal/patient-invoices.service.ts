import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import {
  INVOICE_AUDIT_ACTION,
  InvoiceAuditService,
} from '../payments/invoice-audit.service';
import { InvoiceService } from '../payments/invoice.service';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { StorageService } from '../storage/storage.service';

export const PATIENT_INVOICES_PAGE_MAX = 50;
const DEFAULT_PAGE = 20;

export interface PortalInvoice {
  id: string;
  invoiceNumber: string;
  clinicName: string;
  clinicSlug: string;
  issuedAt: string;
  total: number;
  currency: string;
  status: string;
  paymentStatus: string;
  balanceDue: number;
  appointmentId: string | null;
  /** The family member it was for; null for the patient's own. */
  forDependent: { id: string; name: string | null } | null;
}

export type DocumentAnswer =
  | { status: 'RENDERING' }
  | { status: 'READY'; url: string; expiresAt: string };

interface Row {
  id: string;
  tenantId: string;
  invoice_number: string;
  clinic_name: string;
  clinic_slug: string;
  issued: Date;
  total_amount: string | number;
  currency: string;
  status: string;
  payment_status: string;
  balance_due: string | number | null;
  appointment_id: string | null;
  relationship: string;
  dependent_id: string | null;
  dependent_name: string | null;
}

/**
 * The patient's invoices: those of the clinic records linked to them as SELF or DEPENDENT (never a
 * record only sharing their number), issued (not DRAFT) and not VOID. A family member's invoices made
 * before the patient first booked for them through the portal stay hidden (FR-F005, as for
 * appointments).
 */
const FROM = `
    FROM "patient_customer_links" l
    JOIN "invoices" i
      ON i."customerId" = l."customerId" AND i."tenantId" = l."tenantId" AND i."deleted_at" IS NULL
    JOIN "tenants" t ON t."id" = i."tenantId"
    LEFT JOIN "patient_dependents" d
      ON d."id" = l."dependent_id" AND d."patient_id" = l."patient_id"
   WHERE l."patient_id" = $1 AND l."revoked_at" IS NULL
     AND l."relationship" IN ('SELF', 'DEPENDENT')
     AND i."status"::text NOT IN ('DRAFT', 'VOID')
     AND (l."relationship" <> 'DEPENDENT' OR l."link_source" <> 'PORTAL_BOOKING' OR i."created_at" >= l."created_at")`;

const SELECT = `
  SELECT i."id", i."tenantId", i."invoice_number", t."name" AS "clinic_name", t."slug" AS "clinic_slug",
         COALESCE(i."issued_at", i."created_at") AS "issued", i."total_amount", i."currency",
         i."status"::text AS "status", i."payment_status"::text AS "payment_status", i."balance_due",
         i."appointmentId" AS "appointment_id", l."relationship", l."dependent_id",
         d."full_name" AS "dependent_name"`;

const LIST_SQL = {
  first: `${SELECT} ${FROM}
    ORDER BY COALESCE(i."issued_at", i."created_at") DESC, i."id" DESC LIMIT $2`,
  after: `${SELECT} ${FROM}
    AND (COALESCE(i."issued_at", i."created_at"), i."id") < ($2::timestamptz, $3::uuid)
    ORDER BY COALESCE(i."issued_at", i."created_at") DESC, i."id" DESC LIMIT $4`,
} as const;

const OWNED_SQL = `SELECT i."id", i."tenantId" ${FROM} AND i."id" = $2::uuid LIMIT 1`;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Spec 022, task T055 — the signed-in patient's invoices and their documents
 * (contracts/patient-portal-api.md §Invoices, FR-P005).
 *
 * Every invoice is resolved through a live link of this patient; another patient's invoice, an
 * unknown id, a DRAFT or a VOID one is the same 404. The A4 document and the 80 mm receipt come from
 * the clinic's own renderer (`InvoiceService.getDocumentState`), so the patient gets exactly the
 * document the clinic issued — never before its ZATCA QR code. 202 `RENDERING` until it exists, then
 * a short-lived signed URL. Each download is written to the invoice audit trail without a staff
 * actor.
 *
 * The whole surface is a 404 while `PATIENT_PORTAL_ENABLED` is off.
 */
@Injectable()
export class PatientInvoicesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly invoices: InvoiceService,
    private readonly storage: StorageService,
    private readonly audit: InvoiceAuditService,
    private readonly config: ConfigService,
  ) {}

  async list(
    me: PatientPrincipal,
    query: { cursor?: string; limit?: number },
  ): Promise<{ items: PortalInvoice[]; nextCursor: string | null }> {
    this.assertEnabled();
    const limit = Math.min(
      Math.max(1, Math.trunc(Number(query.limit) || DEFAULT_PAGE)),
      PATIENT_INVOICES_PAGE_MAX,
    );
    const cursor = decodeCursor(query.cursor);
    const rows = (await (cursor
      ? this.dataSource.query(LIST_SQL.after, [
          me.id,
          cursor.at,
          cursor.id,
          limit + 1,
        ])
      : this.dataSource.query(LIST_SQL.first, [me.id, limit + 1]))) as Row[];
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toView),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor(new Date(last.issued), last.id)
          : null,
    };
  }

  async document(
    me: PatientPrincipal,
    id: string,
    format: 'a4' | 'receipt',
  ): Promise<DocumentAnswer> {
    this.assertEnabled();
    const owned = await this.owned(me.id, id);
    const state = await this.invoices.getDocumentState(
      owned.tenantId,
      owned.id,
      undefined,
      format,
    );
    // A DRAFT is excluded by `owned`; `draft` here would mean it changed meanwhile.
    if (state.state === 'draft') throw notFound();
    if (state.state === 'pending') return { status: 'RENDERING' };

    const ttlSeconds = 300;
    const url = await this.storage.getSignedDownloadUrl(
      state.documentKey,
      owned.tenantId,
      ttlSeconds,
    );
    await this.audit.record(
      INVOICE_AUDIT_ACTION.DOCUMENT_DOWNLOADED,
      owned.tenantId,
      owned.id,
    );
    return {
      status: 'READY',
      url,
      expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    };
  }

  private async owned(
    patientId: string,
    id: string,
  ): Promise<{ id: string; tenantId: string }> {
    if (!UUID_RE.test(id)) throw notFound();
    const rows = (await this.dataSource.query(OWNED_SQL, [
      patientId,
      id,
    ])) as Array<{
      id: string;
      tenantId: string;
    }>;
    if (!rows[0]) throw notFound();
    return rows[0];
  }

  private assertEnabled(): void {
    if (this.config.get<string>('PATIENT_PORTAL_ENABLED') !== 'true') {
      throw notFound();
    }
  }
}

function notFound(): AppError {
  return new AppError(ErrorCode.NOT_FOUND, { message: 'Invoice not found' });
}

const num = (v: string | number | null): number => (v === null ? 0 : Number(v));

function toView(r: Row): PortalInvoice {
  return {
    id: r.id,
    invoiceNumber: r.invoice_number,
    clinicName: r.clinic_name,
    clinicSlug: r.clinic_slug,
    issuedAt: new Date(r.issued).toISOString(),
    total: num(r.total_amount),
    currency: r.currency,
    status: r.status,
    paymentStatus: r.payment_status,
    balanceDue: num(r.balance_due),
    appointmentId: r.appointment_id,
    forDependent:
      r.relationship === 'DEPENDENT' && r.dependent_id
        ? { id: r.dependent_id, name: r.dependent_name }
        : null,
  };
}

function encodeCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`, 'utf8').toString('base64url');
}

function decodeCursor(
  value: string | undefined,
): { at: string; id: string } | null {
  if (!value) return null;
  const [at, id] = Buffer.from(value, 'base64url').toString('utf8').split('|');
  if (!at || !id || Number.isNaN(Date.parse(at)) || !UUID_RE.test(id)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, {
      message: 'Invalid cursor',
    });
  }
  return { at, id };
}
