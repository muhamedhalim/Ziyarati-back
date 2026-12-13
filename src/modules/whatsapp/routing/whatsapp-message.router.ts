import { Injectable } from '@nestjs/common';

import {
  ResolvedWhatsappAccount,
  WhatsappAccountResolver,
} from './whatsapp-account.resolver';

export interface WhatsappRouteRequest {
  /** Explicit account selection — takes precedence over branch routing. */
  accountId?: string;
  /** Branch context for hybrid CUSTOM→PLATFORM routing. */
  branchId?: string;
  /**
   * The WABA the message MUST leave from — a template's own WABA. The sender is
   * chosen from the template, never the other way round: the branch / default
   * number is kept when it is on this WABA, otherwise another usable number of
   * the clinic on this WABA is used. Ignored when `accountId` is explicit (the
   * caller then gets a WABA_MISMATCH refusal instead of a silent switch).
   */
  wabaId?: string;
}

/**
 * Single entry point the messaging/execution layer uses to pick a sending
 * identity. Encapsulates the routing policy so service code never branches on
 * mode/credentials itself:
 *
 *   explicit accountId  → that account
 *   else wabaId given   → the branch / default number when it is on that WABA,
 *                         else another usable number of the tenant on it
 *   else branch given   → branch CUSTOM, else branch PLATFORM, else default
 *   else                → the tenant's default connected number
 *
 * There is NO shared platform number: every identity is a per-tenant row (see
 * WhatsappAccountResolver, TECH PROVIDER MODEL).
 *
 * Swapping the policy (e.g. round-robin across multiple numbers in future) is a
 * change here only.
 */
@Injectable()
export class WhatsappMessageRouter {
  constructor(private readonly resolver: WhatsappAccountResolver) {}

  resolveForSend(
    tenantId: string,
    req: WhatsappRouteRequest = {},
  ): Promise<ResolvedWhatsappAccount> {
    if (req.accountId) {
      return this.resolver.byId(tenantId, req.accountId);
    }
    if (req.wabaId) {
      return this.resolver.forBranchOnWaba(tenantId, req.branchId, req.wabaId);
    }
    return this.resolver.forBranch(tenantId, req.branchId);
  }
}
