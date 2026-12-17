import { Logger } from '@nestjs/common';
import { Appointment } from '../../../entities/Calendar&Appointments/Appointment';
import { TenantService } from '../../tenant/tenant.service';
import { PaymentLinkService } from '../../payments/payment-link.service';
import { toolErrorMessage } from './ai-tool-args';

/**
 * The payment link an AI booking may come with. Shared by the staff booking
 * tool, the public booking tools and the WhatsApp booking tools, so all three
 * apply the same `payment_required` rule.
 */
export class AiBookingPaymentLink {
  constructor(
    private readonly tenants: TenantService,
    private readonly paymentLinks: PaymentLinkService,
    private readonly logger: Logger,
  ) {}

  private msg(err: unknown): string {
    return toolErrorMessage(err, this.logger);
  }

  /** Does this clinic take online payment for an uninsured booking? Unreadable means no. */
  async isRequired(tenantId: string): Promise<boolean> {
    try {
      return !!(await this.tenants.getSettings(tenantId)).payment_required;
    } catch {
      return false;
    }
  }

  /**
   * Auto-generates a shareable payment link for an uninsured booking, but
   * ONLY when the tenant's own business rule (`payment_required`) calls for
   * online payment — the backend decision the FR requires. Reuses
   * `PaymentLinkService.create()` verbatim (same marketplace-chargeability
   * gate, same server-priced amount the manual staff flow gets). Never
   * throws: a payments-side failure (clinic not yet payment-approved, no
   * payable total, etc.) must not block a booking that already succeeded.
   */
  async maybeCreate(
    tenantId: string,
    appt: Appointment,
  ): Promise<
    | {
        token: string;
        amount: number;
        currency: string;
        expiresAt?: string;
        payUrl?: string;
      }
    | undefined
  > {
    try {
      const settings = await this.tenants.getSettings(tenantId);
      if (!settings.payment_required) return undefined;

      const amount = Number(appt.total_amount ?? 0);
      if (!(amount > 0)) return undefined;

      const link = await this.paymentLinks.create(tenantId, {
        appointmentId: appt.id,
        amount,
      });
      return {
        token: link.link_token,
        amount: Number(link.amount),
        currency: appt.currency,
        expiresAt: link.expires_at?.toISOString(),
        // The patient-facing page. Built by the payments module, never here.
        payUrl: this.paymentLinks.payUrlFor(link.link_token),
      };
    } catch (err) {
      this.logger.warn(
        `payment link auto-generation skipped for appointment ${appt.id}: ${this.msg(err)}`,
      );
      return undefined;
    }
  }
}
