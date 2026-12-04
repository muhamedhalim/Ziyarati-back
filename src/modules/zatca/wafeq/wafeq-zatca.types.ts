/**
 * The subset of Wafeq's ZATCA API this platform uses, as the public documentation described it on
 * 2026-12-03 (sources: specs/021-zatca-wafeq-einvoicing, §L). Not verified against simulation:
 * the credit-note paths in particular come from truncated pages (plan Q-I4).
 *
 * `template` and `channels` are deliberately absent: ZiyaraTech renders its own invoice and
 * delivers it itself, so Wafeq must never be asked to do either.
 */

export type ZatcaEnvironment = 'simulation' | 'production';

/** Platform-level calls: connected accounts and usage. */
export interface WafeqPlatformContext {
  environment: ZatcaEnvironment;
}

/**
 * Calls made ON BEHALF OF a clinic. The connected account is mandatory: without that header Wafeq
 * would act on the platform's own taxpayer, and a document filed there cannot be removed.
 */
export interface WafeqAccountContext extends WafeqPlatformContext {
  connectedAccountId: string;
  /** `X-ZATCA-Branch`. Printable ASCII only (an HTTP header cannot carry Arabic). */
  branch?: string;
}

/** Simplified (B2C) documents only: the Sandbox scope. */
export type WafeqDocumentKind =
  | 'simplified-invoices'
  | 'simplified-credit-notes';

export interface WafeqConnectedAccountInput {
  name: string;
  address: string;
  city: string;
  business_category: string;
  /** Exactly 15 characters. */
  tax_registration_number: string;
  country?: string;
}

export interface WafeqConnectedAccount extends WafeqConnectedAccountInput {
  id: string;
}

export type WafeqDeviceStatus = 'pending' | 'active' | 'failed' | 'revoked';

export interface WafeqDevice {
  id: string;
  common_name: string;
  status: WafeqDeviceStatus;
  branch: string;
  connected_account: string | null;
}

export interface WafeqPage<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

export type WafeqDocumentStatus =
  | 'PENDING'
  | 'QUEUED'
  | 'PROCESSING'
  | 'REPORTED'
  | 'FAILED'
  | 'ERROR';

export interface WafeqTax {
  type: 'S' | 'Z' | 'E' | 'O';
  percent: string;
  exemption_reason?: string;
  exemption_reason_text?: string;
}

export interface WafeqDiscount {
  /** UNTDID 5189 code. */
  reason: string;
  amount?: string;
  base_amount?: string;
  percent?: string;
}

export interface WafeqLine {
  description: string;
  item: string;
  /** Decimals are sent as strings, as in Wafeq's own examples (the schema says number). */
  quantity: string;
  unit_price: string;
  tax: WafeqTax;
  discounts?: WafeqDiscount[];
}

export interface WafeqAddress {
  building?: string;
  street?: string;
  additional_street?: string;
  district?: string;
  city?: string;
  postal_code?: string;
  province?: string;
  country: string;
}

export interface WafeqSupplier {
  name: string;
  identification: { type: string; value: string };
  address: WafeqAddress;
}

export interface WafeqCustomer {
  name?: string;
  identification?: { type: string; value: string };
  tax_registration_number?: string;
  address?: WafeqAddress;
}

export interface WafeqDocumentInput {
  document_number: string;
  currency: string;
  supply_date: string;
  created_ts?: string;
  tax_amount_type?: 'E' | 'I';
  tax_total?: string;
  note?: string;
  supplier: WafeqSupplier;
  customer: WafeqCustomer;
  line_items: WafeqLine[];
  payment_means?: { code: string; issue_reason?: string };
  /** Credit notes: the document number being credited. */
  reference_document_number?: string;
}

export interface WafeqDocumentRequest {
  document: WafeqDocumentInput;
  /** Our own id; searchable with `keyword=reference:<value>`. */
  reference?: string;
  /** Searchable. Never put personal data here. */
  metadata?: Record<string, string>;
  language?: 'ar' | 'en';
}

export interface WafeqDocumentDetail {
  status: WafeqDocumentStatus;
  reference: string;
  metadata: Record<string, string>;
  qr_code_data: string;
  response: Record<string, unknown> | null;
  created_ts: string;
  sent_ts: string | null;
  reported_ts: string | null;
  document: {
    id: string;
    document_number: string;
    issue_datetime: string;
    supply_date: string;
  };
}

export interface WafeqDocumentSummary {
  status: WafeqDocumentStatus;
  created_ts: string;
  sent_ts: string | null;
  reported_ts: string | null;
  document: { id: string; document_number: string };
}

export interface WafeqValidation {
  document_number: string;
  currency: string;
  issue_datetime: string;
  calculated_total_amount_net: number | string;
  calculated_total_amount_tax: number | string;
  calculated_total_amount_gross: number | string;
  calculated_payable_amount_net: number | string;
  calculated_payable_amount_tax: number | string;
  calculated_payable_amount_gross: number | string;
  provided_tax_total: number | string;
}

export interface WafeqErrorItem {
  attr?: string;
  code?: string;
  detail?: string;
}

export interface WafeqResponse<T> {
  /** HTTP 2xx with a readable body. */
  ok: boolean;
  /** HTTP status; 0 = no response at all (timeout or network failure). */
  status: number;
  /**
   * The parsed body, whatever the status: a rejected report still describes the saved document.
   * `null` when there is none.
   */
  data: T | null;
  /**
   * We cannot tell whether the request took effect (no response, a 5xx, or an unreadable 2xx).
   * A caller must LOOK THE DOCUMENT UP before sending it again.
   */
  outcomeUnknown: boolean;
  /** Worth another attempt later: unknown outcome, 424 (ZATCA unavailable) or 429. */
  transient: boolean;
  errorCode?: string;
  errors: WafeqErrorItem[];
  retryAfterSeconds?: number;
}
