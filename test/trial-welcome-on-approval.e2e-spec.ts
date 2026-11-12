/**
 * The clinic's welcome / "trial started" message is claimed ON the approval
 * transaction — real Postgres, real `TenantService`, real DI.
 *
 * SCOPE: subscription audit 2026-11-11, Phase 2 (SUB-02, owner decision D4).
 * `TenantTrialService` takes `BillingModeService` as an `@Optional()` dependency
 * — a unit test cannot tell whether the real container actually supplies it, and
 * a missing provider would silently turn the welcome off. This file proves the
 * wiring: approve a clinic through `TenantService.approve()` and read the ledger
 * and the outbox.
 *
 * The messages themselves (calendar, delivery, staleness, provider outcome) are
 * proven in `test/integration/trial-engagement-clinic-trial.int-spec.ts`.
 */
// First: forces EMAIL_ENABLED=false so registration never sends mail.
import './utils/sales-self-env.setup';

import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  cleanupTenant,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import { resetBillingMode, setPaidMode } from './utils/subscription-e2e-fixtures';

import { AuthService } from '../src/modules/auth/auth.service';
import { SettingKey } from '../src/modules/platform/settings.registry';
import { SystemSettingService } from '../src/modules/platform/system-setting.service';
import { TenantService } from '../src/modules/tenant/tenant.service';

describe('Welcome message on approval — real Postgres', () => {
  let e2e: E2eApp;
  let settings: SystemSettingService;
  let originalEnabled: boolean;
  const cleanup: string[] = [];

  const sql = <T = unknown>(q: string, p: unknown[] = []): Promise<T[]> =>
    e2e.dataSource.query(q, p);

  const register = async (label: string) => {
    const suffix = `${label}-${randomUUID().slice(0, 8)}`;
    const auth = e2e.moduleRef.get(AuthService, { strict: false });
    const res = await auth.registerOwner({
      clinicName: `Welcome Clinic ${suffix}`,
      slug: `welcome-${suffix}`,
      email: `welcome-${suffix}@example.test`,
      phone: '+966500000000',
      fullName: 'Welcome Owner',
      password: 'StrongPass123!',
      commercialRegistrationNumber: `CR-${suffix}`,
    } as never);
    const tenantId = (res.user as { tenantId: string }).tenantId;
    cleanup.push(tenantId);
    return tenantId;
  };

  const tenants = () => e2e.moduleRef.get(TenantService, { strict: false });
  const approve = (id: string) => tenants().approve(id, randomUUID());

  const ledger = (tenantId: string) =>
    sql<{ stage: string; status: string; subscription_id: string | null }>(
      `SELECT stage, status, subscription_id FROM trial_engagement_messages
        WHERE tenant_id = $1 ORDER BY due_at`,
      [tenantId],
    );
  const outboxFor = async (tenantId: string) => {
    const ids = (await ledger(tenantId)).length
      ? (
          await sql<{ id: string }>(
            `SELECT id FROM trial_engagement_messages WHERE tenant_id = $1`,
            [tenantId],
          )
        ).map((r) => r.id)
      : [];
    if (ids.length === 0) return [];
    return sql<{ dedupe_key: string; job_name: string }>(
      `SELECT dedupe_key, job_name FROM outbox_jobs
        WHERE job_name = 'platform.trialMessage'
          AND payload->>'messageId' = ANY($1::text[])`,
      [ids],
    );
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    settings = e2e.moduleRef.get(SystemSettingService, { strict: false });
    originalEnabled = await settings.getTyped<boolean>(
      SettingKey.TRIAL_MESSAGES_ENABLED,
    );
    await resetBillingMode(e2e);
  }, 90_000);

  afterAll(async () => {
    await settings.upsertByKey(
      SettingKey.TRIAL_MESSAGES_ENABLED,
      originalEnabled,
    );
    await resetBillingMode(e2e);
    for (const id of cleanup)
      await cleanupTenant(e2e, id).catch(() => undefined);
    await e2e.app.close();
  }, 60_000);

  it('PAID mode + messaging on: approval writes the window, the WELCOME row and its outbox job together', async () => {
    await setPaidMode(e2e);
    await settings.upsertByKey(SettingKey.TRIAL_MESSAGES_ENABLED, true);
    const id = await register('on');

    await approve(id);

    const [t] = await sql<{ trial_started_at: Date | null }>(
      `SELECT trial_started_at FROM tenants WHERE id = $1`,
      [id],
    );
    expect(t.trial_started_at).not.toBeNull();
    const rows = await ledger(id);
    expect(rows).toEqual([
      { stage: 'WELCOME', status: 'PENDING', subscription_id: null },
    ]);
    const jobs = await outboxFor(id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].dedupe_key).toMatch(/^trial-msg-/);
  });

  it('suspend → re-approve claims no second welcome — a clinic is welcomed once', async () => {
    await setPaidMode(e2e);
    await settings.upsertByKey(SettingKey.TRIAL_MESSAGES_ENABLED, true);
    const id = await register('re');
    await approve(id);
    await tenants().suspend(id, randomUUID(), 'test');
    await approve(id);

    expect(await ledger(id)).toHaveLength(1);
    expect(await outboxFor(id)).toHaveLength(1);
  });

  it('PAID mode but messaging OFF: the window is written and no message is', async () => {
    await setPaidMode(e2e);
    await settings.upsertByKey(SettingKey.TRIAL_MESSAGES_ENABLED, false);
    const id = await register('off');

    await approve(id);

    const [t] = await sql<{ trial_started_at: Date | null }>(
      `SELECT trial_started_at FROM tenants WHERE id = $1`,
      [id],
    );
    expect(t.trial_started_at).not.toBeNull();
    expect(await ledger(id)).toHaveLength(0);
  });

  it('FREE mode (production today) with messaging on: still no message — nothing changes until PAID', async () => {
    await resetBillingMode(e2e);
    await settings.upsertByKey(SettingKey.TRIAL_MESSAGES_ENABLED, true);
    const id = await register('free');

    await approve(id);

    const [t] = await sql<{ trial_started_at: Date | null }>(
      `SELECT trial_started_at FROM tenants WHERE id = $1`,
      [id],
    );
    expect(t.trial_started_at).not.toBeNull();
    expect(await ledger(id)).toHaveLength(0);
  });
});
