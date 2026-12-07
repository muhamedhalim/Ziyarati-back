import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

import { encryptedJsonTransformer } from '../../common/crypto/encrypted-json.transformer';

export const ZATCA_DOCUMENT_STATUSES = [
  'NOT_REQUIRED',
  'PENDING',
  'AWAITING_DEVICE',
  'WAITING_DEPENDENCY',
  'BLOCKED',
  'SUBMITTING',
  'SUBMITTED',
  'REPORTED',
  'ERROR',
  'FAILED',
  'REJECTED',
  'UNKNOWN',
  'CANCELLED',
] as const;

export type ZatcaDocumentStatus = (typeof ZATCA_DOCUMENT_STATUSES)[number];

/** States somebody should look at: stopped, waiting on something, or unconfirmed. */
export const ATTENTION_DOCUMENT_STATUSES: readonly ZatcaDocumentStatus[] = [
  'AWAITING_DEVICE',
  'WAITING_DEPENDENCY',
  'BLOCKED',
  'ERROR',
  'FAILED',
  'REJECTED',
  'UNKNOWN',
];

/** Nothing left to report. */
export const SETTLED_DOCUMENT_STATUSES: readonly ZatcaDocumentStatus[] = [
  'REPORTED',
  'CANCELLED',
  'NOT_REQUIRED',
];

/**
 * How the Invoices list groups an invoice's e-invoice (one filter per group). The groups never
 * overlap, and a group is only ever derived from a stored status: "reported" and "cleared" mean a
 * provider answer said so. `CLEARED` belongs to standard (B2B) invoices, which are not issued yet,
 * so it matches nothing today.
 */
export const ZATCA_STATUS_GROUPS = [
  'NOT_SUBMITTED',
  'PENDING',
  'REPORTED',
  'CLEARED',
  'FAILED',
  'INSURANCE_HOLD',
] as const;
export type ZatcaStatusGroup = (typeof ZATCA_STATUS_GROUPS)[number];

/** SQL over a `zatca_documents` row aliased `z`; constant text, no input. */
export const ZATCA_STATUS_GROUP_SQL: Record<ZatcaStatusGroup, string> = {
  NOT_SUBMITTED: `z."status" IN ('PENDING', 'AWAITING_DEVICE', 'WAITING_DEPENDENCY')`,
  PENDING: `z."status" IN ('SUBMITTING', 'SUBMITTED', 'ERROR', 'UNKNOWN')`,
  REPORTED: `(z."status" = 'REPORTED' AND z."document_type" LIKE 'SIMPLIFIED%')`,
  CLEARED: `(z."status" = 'REPORTED' AND z."document_type" NOT LIKE 'SIMPLIFIED%')`,
  FAILED: `(z."status" IN ('FAILED', 'REJECTED') OR (z."status" = 'BLOCKED' AND z."status_reason" IS DISTINCT FROM 'INSURANCE_HOLD'))`,
  INSURANCE_HOLD: `(z."status" = 'BLOCKED' AND z."status_reason" = 'INSURANCE_HOLD')`,
};

/** ZATCA's invoice kinds: simplified (B2C, reported) and standard (B2B, cleared). */
export const ZATCA_INVOICE_KINDS = ['SIMPLIFIED', 'STANDARD'] as const;
export type ZatcaInvoiceKind = (typeof ZATCA_INVOICE_KINDS)[number];

export type ZatcaSourceType = 'INVOICE' | 'REFUND' | 'VOID';

export type ZatcaDocumentType = 'SIMPLIFIED_INVOICE' | 'SIMPLIFIED_CREDIT_NOTE';

/** The provider may hold (or be about to hold) the document: it can no longer simply be dropped. */
export const FILED_DOCUMENT_STATUSES: readonly ZatcaDocumentStatus[] = [
  'SUBMITTING',
  'SUBMITTED',
  'ERROR',
  'UNKNOWN',
  'REPORTED',
];

/** Still to be resolved through the device that sent it. */
export const IN_FLIGHT_DOCUMENT_STATUSES: readonly ZatcaDocumentStatus[] = [
  'SUBMITTING',
  'SUBMITTED',
  'ERROR',
  'UNKNOWN',
];

/** The states an owner may send again, after fixing what stopped them. */
export const RESUBMITTABLE_DOCUMENT_STATUSES: readonly ZatcaDocumentStatus[] = [
  'BLOCKED',
  'FAILED',
  'REJECTED',
];

export interface ZatcaValidationMessage {
  code?: string;
  attr?: string;
  message?: string;
}

export interface ZatcaValidationResult {
  errors: ZatcaValidationMessage[];
  warnings: ZatcaValidationMessage[];
}

export interface ZatcaCreditLine {
  itemId: string;
  description: string;
  category: 'S' | 'Z';
  rateBp: number;
  exemptionReason: string | null;
  grossCents: number;
  netCents: number;
  taxCents: number;
}

/** What a credit note takes back. Worked out once, then never changed. */
export interface ZatcaCreditFigures {
  lines: ZatcaCreditLine[];
  breakdown: Array<{ rateBp: number; taxableCents: number; taxCents: number }>;
  taxableCents: number;
  taxCents: number;
  roundingCents: number;
  totalCents: number;
  /** UNTDID 4461, how the money went back. */
  paymentMeansCode: string;
  reason: string;
}

/** pg returns `bigint` as text. Halala amounts are far below 2^53. */
const minor = {
  to: (value: number | null | undefined) => value,
  from: (value: string | null) => (value === null ? null : Number(value)),
};

/**
 * One document that must be reported to ZATCA (spec 021). The row is written with the invoice and
 * its `id` is the `reference` sent to the provider.
 */
const counterColumn = {
  to: (value: number | null | undefined) => value,
  from: (value: string | null) => (value === null ? null : Number(value)),
};

@Entity('zatca_documents')
@Unique('UQ_zatca_documents_id_tenant', ['id', 'tenantId'])
@Unique('UQ_zatca_documents_source', [
  'tenantId',
  'environment',
  'source_type',
  'source_id',
  'document_type',
])
@Index(
  'UQ_zatca_documents_number',
  ['tenantId', 'environment', 'document_type', 'document_number'],
  { unique: true, where: `"status" <> 'CANCELLED'` },
)
@Index('UQ_zatca_documents_provider_id', ['environment', 'wafeq_document_id'], {
  unique: true,
  where: `"wafeq_document_id" IS NOT NULL`,
})
@Index('UQ_zatca_documents_device_inflight', ['device_id'], {
  unique: true,
  where: `"status" = 'SUBMITTING'`,
})
@Index('IDX_zatca_documents_due', ['status', 'next_attempt_at'])
@Index('IDX_zatca_documents_tenant', ['tenantId', 'created_at'])
@Index('IDX_zatca_documents_invoice', ['invoice_id'])
@Index('IDX_zatca_documents_dependency', ['depends_on_document_id'], {
  where: `"depends_on_document_id" IS NOT NULL`,
})
export class ZatcaDocument {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  tenantId!: string;

  @Column({ type: 'varchar', length: 10 })
  environment!: 'simulation' | 'production';

  @Column({ type: 'varchar', length: 8 })
  source_type!: ZatcaSourceType;

  @Column({ type: 'uuid' })
  source_id!: string;

  @Column({ type: 'uuid' })
  invoice_id!: string;

  @Column({ type: 'uuid', nullable: true })
  branch_id!: string | null;

  @Column({ type: 'varchar', length: 24 })
  document_type!: ZatcaDocumentType;

  @Column({ type: 'varchar', length: 64 })
  document_number!: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  reference_document_number!: string | null;

  @Column({ type: 'uuid', nullable: true })
  depends_on_document_id!: string | null;

  /** The tax identity the document is built with: the invoice's, or the current one on resubmit. */
  @Column({ type: 'uuid' })
  profile_version_id!: string;

  /** Credit notes only. */
  @Column({ type: 'jsonb', nullable: true })
  credit_figures?: ZatcaCreditFigures | null;

  /** The rendered PDF of a credit note (an invoice keeps its own). */
  @Column({ type: 'varchar', length: 255, nullable: true })
  document_key?: string | null;

  @Column({ type: 'uuid', nullable: true })
  device_id!: string | null;

  /** The built document, encrypted; hashed over the plaintext. */
  @Column({
    type: 'text',
    nullable: true,
    select: false,
    transformer: encryptedJsonTransformer,
  })
  payload_enc?: unknown;

  @Column({ type: 'char', length: 64, nullable: true })
  payload_sha256!: string | null;

  @Column({ type: 'bigint', nullable: true, transformer: minor })
  taxable_minor!: number | null;

  @Column({ type: 'bigint', nullable: true, transformer: minor })
  tax_minor!: number | null;

  @Column({ type: 'bigint', transformer: minor })
  gross_minor!: number;

  @Column({ type: 'varchar', length: 20 })
  status!: ZatcaDocumentStatus;

  /** A short code only, never a provider message. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  status_reason!: string | null;

  @Column({ type: 'varchar', length: 80, nullable: true })
  wafeq_document_id!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  wafeq_status!: string | null;

  @Column({ type: 'text', nullable: true })
  qr_code_data!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  zatca_issue_datetime!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  sent_ts!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  reported_ts!: Date | null;

  @Column({ type: 'jsonb', nullable: true })
  validation!: ZatcaValidationResult | null;

  @Column({ type: 'int', default: 0 })
  warning_count!: number;

  /** Reports actually started. Above zero, the provider is searched before anything is sent. */
  @Column({ type: 'int', default: 0 })
  attempt_count!: number;

  /** Waits since the last change of state; drives the backoff. */
  @Column({ type: 'int', default: 0 })
  retry_count!: number;

  @Column({ type: 'int', default: 0 })
  resubmit_count!: number;

  @Column({ type: 'timestamptz', nullable: true })
  attempt_started_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  lease_expires_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  next_attempt_at!: Date | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  xml_storage_key!: string | null;

  @Column({ type: 'char', length: 64, nullable: true })
  xml_sha256!: string | null;

  // Read from the signed XML when it is archived; the XML remains the record.
  @Column({ type: 'uuid', nullable: true })
  xml_uuid!: string | null;

  @Column({ type: 'bigint', nullable: true, transformer: counterColumn })
  xml_counter!: number | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  xml_invoice_hash!: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  xml_previous_hash!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
