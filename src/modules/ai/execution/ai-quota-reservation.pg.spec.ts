import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DataSource } from 'typeorm';

import { Subscription } from '../../../entities/SaaS-Core/Subscription';
import { SubscriptionUsage } from '../../../entities/SaaS-Core/SubscriptionUsage';
import { UsageService } from '../../subscription-billing/usage.service';
import { TenantMetricCreditsService } from '../../subscription-billing/tenant-metric-credits.service';
import { currentPeriodMonth } from '../../subscription-billing/usage-metric';
import { AiQuotaReservationService } from './ai-quota-reservation.service';

/**
 * AI-token reservations against a REAL Postgres: the row locks, the
 * meter/reservation transaction, SKIP LOCKED and the ledger attempt windows can
 * only be proven on the database itself.
 *
 * Opt-in: runs only when `ZT_AI_QUOTA_PG_URL` names a DISPOSABLE database that
 * already has every migration applied (e.g. a throwaway pgvector container after
 * `node dist/src/migrate.js run`). Never point it at a shared or production
 * database: it creates and deletes its own tenants and rows.
 */
const URL = process.env.ZT_AI_QUOTA_PG_URL;
const suite = URL ? describe : describe.skip;

suite('AiQuotaReservationService on Postgres', () => {
  let ds: DataSource;
  let usage: UsageService;
  let svc: AiQuotaReservationService;
  const tenant = randomUUID();
  const clinic = randomUUID();
  const period = currentPeriodMonth();

  const meter = async (t = tenant, pm = period): Promise<number> => {
    const [row] = await ds.query(
      `SELECT COALESCE(SUM(ai_tokens_used),0)::bigint AS v FROM subscription_usage
        WHERE tenant_id = $1 AND period_month = $2`,
      [t, pm],
    );
    return Number(row.v);
  };
  const reservation = async (id: string) =>
    (
      await ds.query(`SELECT * FROM ai_quota_reservations WHERE id = $1`, [id])
    )[0];
  const ledgerRow = (
    t: string,
    key: string,
    input: number,
    output: number,
    kind = 'CHAT',
  ) =>
    ds.query(
      `INSERT INTO ai_cost_entries (tenant_id, idempotency_key, request_kind, provider, model, feature, route, channel,
         input_tokens, output_tokens, embedding_tokens, success, pricing_status, cost_owner)
       VALUES ($1,$2,$3,'openai','gpt-5.6-luna','whatsapp_chat','r','WHATSAPP',$4,$5,$6,true,'PRICED','CLINIC')`,
      [
        t,
        key,
        kind,
        kind === 'CHAT' ? input : 0,
        output,
        kind === 'CHAT' ? 0 : input,
      ],
    );
  const requestRow = (
    t: string,
    key: string,
    state: string,
    ageMinutes: number,
  ) =>
    ds.query(
      `INSERT INTO ai_request_executions (tenant_id, idempotency_key, feature, channel, state, updated_at)
       VALUES ($1,$2,'chat','WHATSAPP',$3, now() - ($4::int * interval '1 minute'))`,
      [t, key, state, ageMinutes],
    );
  /** Make a reservation look like it was taken `minutes` ago (a dead turn). */
  const age = (id: string, minutes: number) =>
    ds.query(
      `UPDATE ai_quota_reservations SET created_at = created_at - ($2::int * interval '1 minute') WHERE id = $1`,
      [id, minutes],
    );

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      url: URL,
      entities: [join(__dirname, '../../../entities/**/!(*.spec).{ts,js}')],
    });
    await ds.initialize();
    for (const [id, slug] of [
      [tenant, `zt-q-${tenant.slice(0, 8)}`],
      [clinic, `zt-q-${clinic.slice(0, 8)}`],
    ]) {
      await ds.query(
        `INSERT INTO tenants (id, name, slug, contact_email) VALUES ($1, $2, $2, $3)`,
        [id, slug, `${slug}@x.test`],
      );
    }
    // No plan: the meter records without a cap (the path every unmetered tenant takes).
    const access = { meteringPlan: async () => null };
    usage = new UsageService(
      ds.getRepository(Subscription),
      ds.getRepository(SubscriptionUsage),
      access as never,
      { getActive: async () => null } as never,
      {} as never,
      new TenantMetricCreditsService(ds),
      {} as never,
    );
    svc = new AiQuotaReservationService(ds, usage);
  });

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    for (const t of [tenant, clinic]) {
      await ds.query(`DELETE FROM ai_quota_reservations WHERE tenant_id = $1`, [
        t,
      ]);
      await ds.query(`DELETE FROM ai_cost_entries WHERE tenant_id = $1`, [t]);
      await ds.query(`DELETE FROM ai_request_executions WHERE tenant_id = $1`, [
        t,
      ]);
      await ds.query(`DELETE FROM subscription_usage WHERE tenant_id = $1`, [
        t,
      ]);
      await ds.query(
        `DELETE FROM tenant_metric_credits WHERE "tenantId" = $1`,
        [t],
      );
      await ds.query(`DELETE FROM tenants WHERE id = $1`, [t]);
    }
    await ds.destroy();
  });

  it('standard turn: reserve, settle to the real total, a repeated settle changes nothing', async () => {
    const before = await meter();
    const adm = await svc.reserve({
      tenantId: tenant,
      operationKey: 'std-1',
      kind: 'CHAT',
      amounts: [1500, 1],
    });
    expect(adm).toEqual(
      expect.objectContaining({ applied: true, units: 1500 }),
    );
    expect(await meter()).toBe(before + 1500);

    const legacy = jest.fn();
    expect(
      await svc.settle({
        reservationId: adm.reservationId,
        actualTokens: 420,
        legacy,
      }),
    ).toBe('settled');
    expect(await meter()).toBe(before + 420);
    // Retry / duplicate settlement: no double release, no double charge.
    expect(
      await svc.settle({
        reservationId: adm.reservationId,
        actualTokens: 420,
        legacy,
      }),
    ).toBe('already-settled');
    expect(
      await svc.settle({
        reservationId: adm.reservationId,
        actualTokens: 9999,
        legacy,
      }),
    ).toBe('already-settled');
    expect(await meter()).toBe(before + 420);
    expect(legacy).not.toHaveBeenCalled();
    expect(await reservation(adm.reservationId as string)).toEqual(
      expect.objectContaining({
        status: 'SETTLED',
        settled_by: 'TURN',
        charged_units: '420',
      }),
    );
  });

  it('concurrency: ten simultaneous settlements of one reservation move the meter exactly once', async () => {
    const before = await meter();
    const adm = await svc.reserve({
      tenantId: tenant,
      operationKey: 'conc-1',
      kind: 'CHAT',
      amounts: [1500],
    });
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () =>
        svc.settle({
          reservationId: adm.reservationId,
          actualTokens: 700,
          legacy: jest.fn(),
        }),
      ),
    );
    expect(outcomes.filter((o) => o === 'settled')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'already-settled')).toHaveLength(9);
    expect(await meter()).toBe(before + 700);
  });

  it('concurrency: twenty turns reserving and settling in parallel leave the meter at the sum of their real totals', async () => {
    const before = await meter();
    const totals = Array.from({ length: 20 }, (_, i) => 100 + i * 37);
    await Promise.all(
      totals.map(async (total, i) => {
        const adm = await svc.reserve({
          tenantId: tenant,
          operationKey: `par-${i}`,
          kind: 'CHAT',
          amounts: [1500],
        });
        await svc.settle({
          reservationId: adm.reservationId,
          actualTokens: total,
          legacy: jest.fn(),
        });
      }),
    );
    expect(await meter()).toBe(before + totals.reduce((a, b) => a + b, 0));
  });

  it('crashed turn: the sweep settles the reservation to the billed rounds and closes the claim as UNKNOWN_OUTCOME', async () => {
    const before = await meter();
    const key = 'wamid.dead-1';
    await requestRow(tenant, key, 'PROVIDER_IN_PROGRESS', 30);
    const adm = await svc.reserve({
      tenantId: tenant,
      operationKey: key,
      kind: 'CHAT',
      amounts: [1500],
    });
    await ledgerRow(tenant, `${key}:chat:0`, 300, 50); // one round billed before the process died
    await ledgerRow(tenant, `${key}:failure`, 0, 0); // zero-token marker, never counted
    await age(adm.reservationId as string, 60);
    expect(await meter()).toBe(before + 1500);

    // Two sweeps at once (two worker replicas): one recovers, the other finds nothing.
    const [a, b] = await Promise.all([svc.recoverStale(), svc.recoverStale()]);
    expect(a.recovered + b.recovered).toBe(1);
    expect(await meter()).toBe(before + 350);
    const row = await reservation(adm.reservationId as string);
    expect(row).toEqual(
      expect.objectContaining({
        status: 'RECOVERED',
        settled_by: 'RECOVERY',
        outcome_unknown: true,
      }),
    );
    const [req] = await ds.query(
      `SELECT state, error_code FROM ai_request_executions WHERE tenant_id = $1 AND idempotency_key = $2`,
      [tenant, key],
    );
    expect(req).toEqual({
      state: 'UNKNOWN_OUTCOME',
      error_code: 'STALE_CLAIM',
    });

    // A slow (not dead) turn that finishes after the sweep: one more round, then its own settle.
    await ledgerRow(tenant, `${key}:chat:1`, 120, 30);
    expect(
      await svc.settle({
        reservationId: adm.reservationId,
        actualTokens: 500,
        legacy: jest.fn(),
      }),
    ).toBe('settled');
    expect(await meter()).toBe(before + 500);
    // And the sweep never touches it again.
    expect((await svc.recoverStale()).recovered).toBe(0);
    expect(await meter()).toBe(before + 500);
  });

  it('a live turn is left alone even when its reservation is old', async () => {
    const key = 'wamid.alive-1';
    await requestRow(tenant, key, 'PROVIDER_IN_PROGRESS', 0);
    const adm = await svc.reserve({
      tenantId: tenant,
      operationKey: key,
      kind: 'CHAT',
      amounts: [1500],
    });
    await age(adm.reservationId as string, 60);
    const before = await meter();
    const r = await svc.recoverStale();
    expect(r.skippedAlive).toBeGreaterThanOrEqual(1);
    expect(await meter()).toBe(before);
    expect((await reservation(adm.reservationId as string)).status).toBe(
      'RESERVED',
    );
    await svc.settle({
      reservationId: adm.reservationId,
      actualTokens: 0,
      legacy: jest.fn(),
    });
  });

  it('retry of the same key: each attempt is settled from its own rounds only', async () => {
    const before = await meter();
    const key = 'wamid.retry-1';
    // Attempt 1 died before reaching the provider (claim stays STARTED, stale).
    await requestRow(tenant, key, 'STARTED', 30);
    const first = await svc.reserve({
      tenantId: tenant,
      operationKey: key,
      kind: 'CHAT',
      amounts: [1500],
    });
    await age(first.reservationId as string, 60);
    // Attempt 2 (the retry) runs a round and settles normally.
    const second = await svc.reserve({
      tenantId: tenant,
      operationKey: key,
      kind: 'CHAT',
      amounts: [1500],
    });
    await ledgerRow(tenant, `${key}:chat:0`, 400, 60);
    await svc.settle({
      reservationId: second.reservationId,
      actualTokens: 460,
      legacy: jest.fn(),
    });
    expect(await meter()).toBe(before + 1500 + 460);

    // The sweep releases attempt 1 entirely: attempt 2's round is not counted twice.
    await ds.query(
      `UPDATE ai_request_executions SET state = 'COMPLETED' WHERE tenant_id = $1 AND idempotency_key = $2`,
      [tenant, key],
    );
    await svc.recoverStale();
    expect(await meter()).toBe(before + 460);
    expect(await reservation(first.reservationId as string)).toEqual(
      expect.objectContaining({
        status: 'RECOVERED',
        actual_tokens: '0',
        outcome_unknown: false,
      }),
    );
  });

  it('guest turn: the ledger rows under the chosen clinic are found; the clinic meter is never touched', async () => {
    const clinicBefore = await meter(clinic);
    const before = await meter();
    const key = 'guest-turn-1';
    await requestRow(tenant, key, 'PROVIDER_IN_PROGRESS', 30);
    const adm = await svc.reserve({
      tenantId: tenant,
      operationKey: key,
      kind: 'CHAT',
      amounts: [1500],
    });
    await svc.setLedgerTenant(adm.reservationId, clinic);
    await ledgerRow(clinic, `${key}:chat:0`, 200, 20);
    await age(adm.reservationId as string, 60);
    await svc.recoverStale();
    expect(await meter()).toBe(before + 220);
    expect(await meter(clinic)).toBe(clinicBefore);
  });

  it('a reservation from last month is settled in last month, not the current one', async () => {
    const [y, m] = period.split('-').map(Number);
    const prev =
      m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    await ds.query(
      `INSERT INTO subscription_usage (tenant_id, subscription_id, period_month, ai_tokens_used) VALUES ($1, NULL, $2, 5000)`,
      [tenant, prev],
    );
    const adm = await svc.reserve({
      tenantId: tenant,
      operationKey: 'month-edge',
      kind: 'CHAT',
      amounts: [1500],
    });
    // Taken in the last minutes of the previous month: undo its increment there.
    await ds.query(
      `UPDATE subscription_usage SET ai_tokens_used = ai_tokens_used - 1500 WHERE tenant_id = $1 AND period_month = $2 AND subscription_id IS NULL`,
      [tenant, period],
    );
    await ds.query(
      `UPDATE subscription_usage SET ai_tokens_used = ai_tokens_used + 1500 WHERE tenant_id = $1 AND period_month = $2`,
      [tenant, prev],
    );
    await ds.query(
      `UPDATE ai_quota_reservations SET period_month = $2 WHERE id = $1`,
      [adm.reservationId, prev],
    );
    const current = await meter();
    await svc.settle({
      reservationId: adm.reservationId,
      actualTokens: 300,
      legacy: jest.fn(),
    });
    expect(await meter(tenant, prev)).toBe(5000 + 300);
    expect(await meter()).toBe(current);
  });

  it('indexing embedding: the sweep charges the ledger row of that exact operation, or releases it when none was written', async () => {
    const before = await meter();
    const billed = await svc.reserve({
      tenantId: tenant,
      operationKey: 'embedding:abc:1',
      kind: 'EMBEDDING',
      amounts: [900],
    });
    await ledgerRow(tenant, 'embedding:abc:1', 640, 0, 'EMBEDDING');
    const lost = await svc.reserve({
      tenantId: tenant,
      operationKey: 'embedding:abc:2',
      kind: 'EMBEDDING',
      amounts: [900],
    });
    await age(billed.reservationId as string, 60);
    await age(lost.reservationId as string, 60);
    await svc.recoverStale();
    expect(await meter()).toBe(before + 640);
    expect(
      (await reservation(lost.reservationId as string)).outcome_unknown,
    ).toBe(true);
  });

  it('credit-funded reservation: the surplus goes back to the credit balance too', async () => {
    await ds.query(
      `INSERT INTO tenant_metric_credits ("tenantId", metric, credited_units, debited_units, balance_units)
       VALUES ($1, 'AI_TOKENS', 5000, 1500, 3500)`,
      [tenant],
    );
    const id = randomUUID();
    await ds.query(
      `INSERT INTO ai_quota_reservations (id, tenant_id, ledger_tenant_id, operation_key, kind, period_month, funded_by, reserved_units, charged_units)
       VALUES ($1, $2, $2, 'credit-1', 'CHAT', $3, 'credit', 1500, 1500)`,
      [id, tenant, period],
    );
    await ds.query(
      `UPDATE subscription_usage SET ai_tokens_used = ai_tokens_used + 1500 WHERE tenant_id = $1 AND period_month = $2 AND subscription_id IS NULL`,
      [tenant, period],
    );
    await svc.settle({
      reservationId: id,
      actualTokens: 500,
      legacy: jest.fn(),
    });
    const [c] = await ds.query(
      `SELECT debited_units, balance_units FROM tenant_metric_credits WHERE "tenantId" = $1 AND metric = 'AI_TOKENS'`,
      [tenant],
    );
    expect(c).toEqual({ debited_units: '500', balance_units: '4500' });
  });
});
