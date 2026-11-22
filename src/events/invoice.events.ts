/**
 * A clinic invoice was voided (spec 018, OD-3, task T042). Emitted AFTER the
 * void commits — the invoice carried no captured payment, so nothing was owed
 * back; its balance simply left the receivables.
 */
export const INVOICE_EVENT = { VOIDED: 'invoice.voided' } as const;

export class InvoiceVoidedEvent {
  static readonly eventName = INVOICE_EVENT.VOIDED;
  constructor(
    readonly tenantId: string,
    readonly invoiceId: string,
    /** The balance that left the receivables, in MINOR units (cents). */
    readonly clearedBalanceMinor: number,
  ) {}
}
