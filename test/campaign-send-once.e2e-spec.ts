/**
 * Phase 6 (IDM-01/02) - at-least-once execution must not re-send a campaign
 * message. Real Postgres via `createE2eApp()`; ONLY the delivery provider is
 * replaced (no real Meta call is ever made). Proves the DB-level guard, not
 * just the unit-level mock:
 *   - N concurrent dispatches of one recipient call the provider at most once;
 *   - an ambiguous provider result parks the recipient UNCERTAIN, and a
 *     redelivered job does not call the provider again;
 *   - a crash after the provider accepted (no provider_ref written) is parked
 *     UNCERTAIN by the stale sweep, never reset to PENDING.
 */
import { randomUUID } from 'node:crypto';

import type { DeepPartial } from 'typeorm';

import {
  createE2eApp,
  cleanupTenant,
  createOwnerFixture,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import { Campaign } from '../src/entities/Campaigns/Campaign';
import { CampaignRun } from '../src/entities/Campaigns/CampaignRun';
import { CampaignRecipient } from '../src/entities/Campaigns/CampaignRecipient';
import { Customer } from '../src/entities/CRM/Customer';
import {
  CampaignExecution,
  CampaignLifecycle,
  CampaignType,
  RecipientProcessing,
} from '../src/entities/enums';
import { CampaignDispatchService } from '../src/modules/campaigns/campaign-dispatch.service';
import { CampaignDeliveryFactory } from '../src/modules/campaigns/delivery/campaign-delivery.factory';

const MARK = `idm-${randomUUID().slice(0, 8)}`;

describe('Campaign send-once - real Postgres, fake provider (IDM-01/02)', () => {
  let e2e: E2eApp;
  let tenantId: string;
  let dispatch: CampaignDispatchService;
  let send: jest.Mock;
  let runId: string;
  let campaignId: string;

  beforeAll(async () => {
    e2e = await createE2eApp();
    tenantId = (await createOwnerFixture(e2e, MARK)).tenantId;
    dispatch = e2e.app.get(CampaignDispatchService);
    send = jest.fn();
    jest.spyOn(e2e.app.get(CampaignDeliveryFactory), 'resolve').mockReturnValue({
      supports: () => true,
      send,
    } as never);

    const campaign = await e2e.dataSource.getRepository(Campaign).save(
      e2e.dataSource.getRepository(Campaign).create({
        tenant: { id: tenantId },
        type: CampaignType.PROMOTION,
        name: `send-once ${MARK}`,
        lifecycle: CampaignLifecycle.ACTIVE,
        channel: 'WHATSAPP',
      } as DeepPartial<Campaign>),
    );
    campaignId = campaign.id;
    const run = await e2e.dataSource.getRepository(CampaignRun).save(
      e2e.dataSource.getRepository(CampaignRun).create({
        tenant: { id: tenantId },
        campaign: { id: campaignId },
        execution: CampaignExecution.PROCESSING,
        total_recipients: 0,
        idempotency_key: randomUUID(),
      } as DeepPartial<CampaignRun>),
    );
    runId = run.id;
  }, 60_000);

  afterAll(async () => {
    await cleanupTenant(e2e, tenantId);
    await e2e.app.close();
  }, 30_000);

  beforeEach(() => send.mockReset());

  async function recipient() {
    await e2e.dataSource
      .getRepository(CampaignRun)
      .update({ id: runId }, { execution: CampaignExecution.PROCESSING });
    const customer = await e2e.dataSource.getRepository(Customer).save(
      e2e.dataSource.getRepository(Customer).create({
        tenant: { id: tenantId },
        full_name: `r ${randomUUID().slice(0, 6)}`,
        phone: `+9665${Math.floor(10000000 + Math.random() * 89999999)}`,
        marketing_opt_in: true,
        is_active: true,
      } as DeepPartial<Customer>),
    );
    return e2e.dataSource.getRepository(CampaignRecipient).save(
      e2e.dataSource.getRepository(CampaignRecipient).create({
        run: { id: runId },
        campaign: { id: campaignId },
        customer: { id: customer.id },
        processing: RecipientProcessing.PENDING,
      } as DeepPartial<CampaignRecipient>),
    );
  }
  const reload = (id: string) =>
    e2e.dataSource.getRepository(CampaignRecipient).findOneOrFail({ where: { id } });

  it('8 concurrent dispatches of one recipient call the provider at most once', async () => {
    const r = await recipient();
    send.mockImplementation(async () => {
      await new Promise((res) => setTimeout(res, 150));
      return { success: true, providerRef: `wamid.${randomUUID()}` };
    });
    await Promise.all(
      Array.from({ length: 8 }, () => dispatch.dispatch(tenantId, runId, r.id)),
    );
    expect(send).toHaveBeenCalledTimes(1); // exactly once: not 0 (gated) and not 8
  });

  it('an ambiguous result parks the recipient UNCERTAIN; a redelivered job never calls the provider again', async () => {
    const r = await recipient();
    send.mockResolvedValue({ success: false, ambiguous: true, error: 'Meta API timeout' });
    const first = await dispatch.dispatch(tenantId, runId, r.id);
    expect(first.status).toBe('uncertain');
    const row = await reload(r.id);
    expect(row.outcome_uncertain).toBe(true);
    expect(row.send_attempted).toBe(true);

    send.mockClear();
    await dispatch.dispatch(tenantId, runId, r.id); // BullMQ redelivery
    expect(send).not.toHaveBeenCalled();
  });

  it('a worker that died after the provider accepted is parked UNCERTAIN by the sweep, not reset to PENDING', async () => {
    const r = await recipient();
    await e2e.dataSource.getRepository(CampaignRecipient).update(
      { id: r.id },
      {
        processing: RecipientProcessing.DISPATCHING,
        send_attempted: true,
        dispatch_started_at: new Date(Date.now() - 60 * 60_000),
      },
    );
    const { parked } = await dispatch.parkStaleAttempts();
    expect(parked).toBeGreaterThanOrEqual(1);
    const row = await reload(r.id);
    expect(row.processing).toBe(RecipientProcessing.FAILED);
    expect(row.outcome_uncertain).toBe(true);

    await dispatch.dispatch(tenantId, runId, r.id);
    expect(send).not.toHaveBeenCalled();
  });
});
