import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import { SUBSCRIPTION_EVENT } from '../../../events/subscription.events';
import {
  CLINIC_CATALOG_EVENT,
  type ClinicCatalogChangedEvent,
} from '../../../events/clinic-catalog.events';
import { AccessControlService } from '../../subscription-billing/access-control.service';
import { AiTrainingFileService } from '../ai-training-file.service';

/**
 * Keeps the knowledge index in step with changes made elsewhere.
 *
 * Plan: knowledge saved on a plan without AI is parked unembedded. When a
 * subscription change may have given the clinic AI, index it. The service
 * re-checks the entitlement itself, so a change that did not add AI does
 * nothing. Changes with no event (a super-admin grant, free mode) are picked up
 * the next time the Knowledge overview is read.
 *
 * Catalog: the owner's notes about a service or doctor are re-indexed when that
 * record changes what they render to. Changes with no event are picked up by the
 * worker sweep (`refreshStaleTemplates`).
 */
@Injectable()
export class KnowledgeSyncListener {
  private readonly logger = new Logger(KnowledgeSyncListener.name);

  constructor(
    private readonly sources: AiTrainingFileService,
    private readonly access: AccessControlService,
  ) {}

  @OnEvent(SUBSCRIPTION_EVENT.ACTIVATED)
  @OnEvent(SUBSCRIPTION_EVENT.TRIAL_STARTED)
  @OnEvent(SUBSCRIPTION_EVENT.PLAN_CHANGED)
  @OnEvent(SUBSCRIPTION_EVENT.REACTIVATED)
  async onSubscriptionChanged(event: { tenantId: string }): Promise<void> {
    try {
      // The cached decision may still describe the previous plan.
      this.access.invalidate(event.tenantId);
      await this.sources.resumeAwaitingPlan(event.tenantId);
    } catch (err) {
      // The parked rows stay as they are; the next overview read retries.
      this.logger.warn(
        `Knowledge resume failed tenant=${event.tenantId}: ${(err as Error).message}`,
      );
    }
  }

  @OnEvent(CLINIC_CATALOG_EVENT.SERVICE_CHANGED)
  @OnEvent(CLINIC_CATALOG_EVENT.STAFF_CHANGED)
  async onCatalogChanged(event: ClinicCatalogChangedEvent): Promise<void> {
    try {
      await this.sources.refreshTemplate(event.tenantId);
    } catch (err) {
      // The worker sweep retries.
      this.logger.warn(
        `Knowledge refresh failed tenant=${event.tenantId}: ${(err as Error).message}`,
      );
    }
  }
}
