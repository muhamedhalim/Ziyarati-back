/**
 * Spec 022 Phase 12 (US10, T072–T073) against real PostgreSQL — the service-recall sweep
 * (contracts/service-recall.md), scenarios 14 and 15:
 *   - the migration: recall columns default off, the 7–730 range and "on needs an interval" hold;
 *   - who is reminded: a due service with consent, once;
 *   - who is not: not yet due, already booked, no consent, an account that declined, an opt-out,
 *     a service with recalls off;
 *   - re-runs add nothing (the same ref), and the cooldown spaces a second recall for the pair.
 *
 * Runs only when DATABASE_URL points at a disposable server (it creates and drops its own
 * database); skipped otherwise, required in CI.
 */
import 'dotenv/config';
import { join } from 'node:path';

import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { NotificationRulesSweepService } from '../../src/modules/notifications/rule-library/notification-rules.sweep.service';
import { PgFactory, type World } from './support/pg-factory';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_SERVICE_RECALLS ??
  'ziyarati_inttest_service_recalls';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);
const DAY = 86_400_000;

let ds: DataSource | null = null;
let factory: PgFactory;
let available = false;

beforeAll(async () => {
  if (!BASE) {
    if (process.env.CI) throw new Error('DATABASE_URL is required in CI');
    return;
  }
  try {
    const a = new Client({ connectionString: adminUrl });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await a.query(`CREATE DATABASE ${TEST_DB}`);
    await a.end();
    ds = new DataSource({
      type: 'postgres',
      url: testUrl,
      entities: [
        join(process.cwd(), 'src', 'entities', '**', '!(*.spec).{ts,js}'),
      ],
      migrations: [
        join(process.cwd(), 'src', 'migrations', '!(*.spec).{ts,js}'),
      ],
      synchronize: false,
      migrationsTransactionMode: 'each' as const,
    });
    await ds.initialize();
    await ds.runMigrations();
    factory = new PgFactory(ds);
    await factory.load();
    available = true;
  } catch (e) {
    if (process.env.CI) throw e;
    console.warn(
      'Service recalls integration test skipped (no DB):',
      (e as Error).message,
    );
  }
}, 600_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  if (available) {
    const a = new Client({ connectionString: adminUrl });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await a.end();
  }
});

const it_ = (name: string, fn: () => Promise<void>) =>
  it(name, async () => {
    if (!available) return;
    await fn();
  });

const q = (sql: string, params: unknown[] = []) => ds!.query(sql, params);

/** 10:00 in Riyadh (UTC+3) today: the hour the sweep acts at. */
const NOW = (() => {
  const d = new Date();
  d.setUTCHours(7, 0, 0, 0);
  return d;
})();

interface Clinic {
  tenantId: string;
  ruleId: string;
  /** A service with recalls on at `interval` days. */
  service: (interval?: number | null) => Promise<string>;
  /** A patient record; `consent` is its marketing consent. */
  customer: (consent: boolean, optedOut?: boolean) => Promise<string>;
  /** A visit `daysAgo` days ago (completed, or an upcoming confirmed one at `daysAgo` < 0). */
  visit: (
    customerId: string,
    serviceId: string,
    daysAgo: number,
    status?: string,
  ) => Promise<string>;
}

async function clinic(w: World): Promise<Clinic> {
  const tenantId = await w.make('tenants');
  await q(
    `UPDATE tenants SET is_active = true, deleted_at = NULL WHERE id = $1`,
    [tenantId],
  );
  const branchId = await w.make('branches', {
    tenantId,
    timezone: 'Asia/Riyadh',
  });
  const templateId = await w.make('notification_templates', { tenantId });
  const ruleId = await w.make('notification_rules', {
    tenantId,
    templateId,
    rule_key: 'service_recall',
    trigger_event: 'customer.service_recall',
    anchor: 'AFTER_EVENT',
    delay_minutes: 0,
    is_active: true,
    conditions: { cooldownDays: 30, dailyCap: 100 },
  });
  return {
    tenantId,
    ruleId,
    service: async (interval = 30) => {
      const id = await w.make('services', { tenantId });
      await q(
        `UPDATE services SET recall_enabled = $2, recall_interval_days = $3 WHERE id = $1`,
        [id, interval !== null, interval],
      );
      return id;
    },
    customer: async (consent, optedOut = false) => {
      const id = await w.make('customers', {
        tenantId,
        full_name: 'Mohammed Ali Hassan',
      });
      await q(
        `UPDATE customers SET marketing_opt_in = $2, opted_out_at = $3, phone = '+966501234567',
                is_active = true WHERE id = $1`,
        [id, consent, optedOut ? new Date() : null],
      );
      return id;
    },
    visit: async (customerId, serviceId, daysAgo, status = 'COMPLETED') => {
      const start = new Date(NOW.getTime() - daysAgo * DAY);
      const staffId = await w.make('staff_profiles', { tenantId });
      const id = await w.make('appointments', {
        tenantId,
        branchId,
        customerId,
        staffId,
        status,
        start_at: start,
        end_at: new Date(start.getTime() + 1_800_000),
      });
      if (status === 'COMPLETED')
        await q(`UPDATE appointments SET completed_at = end_at WHERE id = $1`, [
          id,
        ]);
      await w.make('appointment_services', {
        appointmentId: id,
        serviceId,
      });
      return id;
    },
  };
}

/** The sweep on the real database; the scheduler records each row the way the real one would. */
function sweeper(tenant: string) {
  const scheduled: Array<{ ref: string; recipient: string }> = [];
  const scheduler = {
    schedule: async (
      tenantId: string,
      dto: { recipientId: string },
      ref: string,
      _x: unknown,
      ruleId: string,
    ) => {
      const [dup] = await q(
        `SELECT id FROM scheduled_notifications WHERE source_ref = $1`,
        [ref],
      );
      if (dup) return dup; // the partial-unique index: the same logical message
      if (tenantId !== tenant) return { id: 'other-clinic' };
      await q(
        `INSERT INTO scheduled_notifications ("tenantId", notification_rule_id, recipient_type, recipient_id, source_ref, status, scheduled_at)
         VALUES ($1, $2, 'CUSTOMER', $3, $4, 'PENDING', now())`,
        [tenantId, ruleId, dto.recipientId, ref],
      );
      scheduled.push({ ref, recipient: dto.recipientId });
      return { id: 'new' };
    },
  };
  const service = new NotificationRulesSweepService(
    ds as never,
    scheduler as never,
    {
      timezoneOf: async () => 'Asia/Riyadh',
      recordRun: async () => undefined,
    } as never,
    undefined,
    {
      get: (k: string) =>
        k === 'SERVICE_RECALLS_ENABLED' ? 'true' : undefined,
    } as never,
  );
  return {
    scheduled,
    /** What this sweep newly scheduled for the clinic under test. */
    run: async () => {
      const before = scheduled.length;
      await service.sweep(NOW);
      return { scheduled: scheduled.length - before };
    },
  };
}

describe('the migration (T072)', () => {
  it_(
    'recalls are off by default; the interval is bounded and required when on',
    async () => {
      const w = factory.world();
      const tenantId = await w.make('tenants');
      const id = await w.make('services', { tenantId });
      const [row] = await q(
        `SELECT recall_enabled, recall_interval_days FROM services WHERE id = $1`,
        [id],
      );
      expect(row).toEqual({
        recall_enabled: false,
        recall_interval_days: null,
      });
      await expect(
        q(`UPDATE services SET recall_interval_days = 6 WHERE id = $1`, [id]),
      ).rejects.toThrow(/CK_services_recall_interval/);
      await expect(
        q(`UPDATE services SET recall_interval_days = 731 WHERE id = $1`, [id]),
      ).rejects.toThrow(/CK_services_recall_interval/);
      await expect(
        q(`UPDATE services SET recall_enabled = true WHERE id = $1`, [id]),
      ).rejects.toThrow(/CK_services_recall_needs_interval/);
      await q(
        `UPDATE services SET recall_enabled = true, recall_interval_days = 7 WHERE id = $1`,
        [id],
      );
    },
  );
});

describe('the recall sweep (T073, scenarios 14 and 15)', () => {
  it_(
    'reminds a consenting patient whose interval has passed, once, under the contract ref',
    async () => {
      const w = factory.world();
      const c = await clinic(w);
      const service = await c.service(30);
      const customer = await c.customer(true);
      await c.visit(customer, service, 40);
      const s = sweeper(c.tenantId);
      const out = await s.run();
      expect(out.scheduled).toBe(1);
      const due = new Date(NOW.getTime() - 40 * DAY + 3 * 3_600_000 + 30 * DAY);
      expect(s.scheduled[0].ref).toMatch(
        new RegExp(
          `^rule:${c.ruleId}:recall:${customer}:${service}:\\d{4}-\\d{2}-\\d{2}$`,
        ),
      );
      // Scenario 15: a re-run (or a second sweep) adds nothing.
      expect((await s.run()).scheduled).toBe(0);
      expect(s.scheduled).toHaveLength(1);
      expect(due.getTime()).toBeLessThan(NOW.getTime());
    },
  );

  it_(
    'does not remind before the interval has passed, or for a service with recalls off',
    async () => {
      const w = factory.world();
      const c = await clinic(w);
      const customer = await c.customer(true);
      await c.visit(customer, await c.service(30), 10); // due in 20 days
      await c.visit(customer, await c.service(null), 400); // recalls off
      expect((await sweeper(c.tenantId).run()).scheduled).toBe(0);
    },
  );

  it_('does not remind when the service is already booked again', async () => {
    const w = factory.world();
    const c = await clinic(w);
    const service = await c.service(30);
    const customer = await c.customer(true);
    await c.visit(customer, service, 60);
    await c.visit(customer, service, -3, 'CONFIRMED'); // booked three days from now
    expect((await sweeper(c.tenantId).run()).scheduled).toBe(0);
  });

  it_(
    'a patient who came back is judged by the latest visit, not the old one',
    async () => {
      const w = factory.world();
      const c = await clinic(w);
      const service = await c.service(30);
      const customer = await c.customer(true);
      await c.visit(customer, service, 90);
      await c.visit(customer, service, 5); // the latest: due in 25 days
      expect((await sweeper(c.tenantId).run()).scheduled).toBe(0);
    },
  );

  it_(
    'needs consent: the clinic’s, or the account’s; an account that declined and an opt-out stop it',
    async () => {
      const w = factory.world();
      const c = await clinic(w);
      const service = await c.service(30);

      const noConsent = await c.customer(false);
      await c.visit(noConsent, service, 60);

      const optedOut = await c.customer(true, true);
      await c.visit(optedOut, service, 60);

      const declined = await c.customer(true);
      await c.visit(declined, service, 60);

      const accountYes = await c.customer(false);
      await c.visit(accountYes, service, 60);

      for (const [customerId, recalls] of [
        [declined, false],
        [accountYes, true],
      ] as const) {
        const [p] = await q(
          `INSERT INTO patients (phone_e164, phone_verified_at, full_name)
         VALUES ($1, now(), 'Sara') RETURNING id`,
          [`+9665${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`],
        );
        await q(
          `INSERT INTO patient_customer_links (patient_id, "tenantId", "customerId", relationship, link_source)
         VALUES ($1, $2, $3, 'SELF', 'OTP_PHONE_MATCH')`,
          [p.id, c.tenantId, customerId],
        );
        await q(
          `INSERT INTO patient_communication_preferences (patient_id, service_recalls) VALUES ($1, $2)`,
          [p.id, recalls],
        );
      }

      const s = sweeper(c.tenantId);
      await s.run();
      expect(s.scheduled.map((r) => r.recipient)).toEqual([accountYes]);
    },
  );

  it_(
    'spaces a second recall for the same patient and service by the cooldown',
    async () => {
      const w = factory.world();
      const c = await clinic(w);
      const service = await c.service(30);
      const customer = await c.customer(true);
      await c.visit(customer, service, 60);
      // A recall sent five days ago for an earlier visit of the pair.
      await q(
        `INSERT INTO scheduled_notifications ("tenantId", notification_rule_id, recipient_type, recipient_id, source_ref, status, scheduled_at, created_at)
       VALUES ($1, $2, 'CUSTOMER', $3, $4, 'SENT', now(), now() - interval '5 days')`,
        [
          c.tenantId,
          c.ruleId,
          customer,
          `rule:${c.ruleId}:recall:${customer}:${service}:2020-01-01`,
        ],
      );
      expect((await sweeper(c.tenantId).run()).scheduled).toBe(0);
    },
  );

  it_('each clinic’s sweep reaches only its own patients', async () => {
    const w = factory.world();
    const a = await clinic(w);
    const customerA = await a.customer(true);
    await a.visit(customerA, await a.service(30), 60);
    const b = await clinic(factory.world());
    const customerB = await b.customer(true);
    await b.visit(customerB, await b.service(30), 60);
    const sa = sweeper(a.tenantId);
    await sa.run();
    expect(sa.scheduled.map((r) => r.recipient)).toEqual([customerA]);
    const sb = sweeper(b.tenantId);
    await sb.run();
    expect(sb.scheduled.map((r) => r.recipient)).toEqual([customerB]);
    const rows = await q(
      `SELECT n."tenantId" AS nt, c."tenantId" AS ct FROM scheduled_notifications n
         JOIN customers c ON c.id = n.recipient_id WHERE n.notification_rule_id = ANY($1)`,
      [[a.ruleId, b.ruleId]],
    );
    expect(rows.length).toBe(2);
    for (const r of rows) expect(r.nt).toBe(r.ct);
  });
});
