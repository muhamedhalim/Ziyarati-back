/**
 * Spec 018, T094 (T7, US7 AC7) — the commission → agreement migration script and
 * its catch-up mode, against REAL Postgres: dry run by default, the latest rule per
 * scope wins with every conflict listed, version 1 starts on the clinic-local date
 * of the go-live, a second apply writes nothing, and the catch-up records the
 * visits that were completed before an agreement existed (and their refunds).
 *
 * Needs a migrated, RBAC-seeded Postgres via `SeedDataSource` (`DATABASE_URL`) —
 * NEVER the dev or production database.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../../seed/data-source';
import { infraUnavailable } from '../../../../test/utils/require-infra';
import {
  ORACLE,
  removeFinanceOracle,
  seedFinanceOracle,
} from '../../../../test/fixtures/finance-oracle.seed';
import { recordSaleForCompletedVisit } from '../../consultation-sales/consultation-sales.service';
import {
  catchUpCompensation,
  migrateCommissionAgreements,
} from '../../../../scripts/migrate-commission-agreements';

const T = ORACLE.tenantA;

describe('migrate-commission-agreements — real Postgres', () => {
  let ds: DataSource;
  let available = false;

  const it_ = (name: string, fn: () => Promise<void>) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      60_000,
    );

  const mkDoctor = async (label: string): Promise<string> => {
    const suffix = `${label}-${randomUUID().slice(0, 6)}`;
    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active, "tenantId") VALUES ($1,$2,true,$3) RETURNING id`,
      [`mig-${suffix}@example.test`, `Dr ${label}`, T],
    );
    const [s] = await ds.query(
      `INSERT INTO staff_profiles ("tenantId", user_id, public_slug, is_available_for_booking)
       VALUES ($1,$2,$3,true) RETURNING id`,
      [T, u.id, `mig-${suffix}`],
    );
    return s.id as string;
  };

  const rule = (
    staffId: string,
    type: 'PERCENT' | 'FIXED',
    value: number,
    serviceId: string | null,
    createdAt: string,
  ) =>
    ds.query(
      `INSERT INTO staff_commissions ("staffId","tenantId","serviceId", commission_type, commission_value, created_at)
       VALUES ($1,$2,$3,$4,$5,$6::timestamptz) RETURNING id`,
      [staffId, T, serviceId, type, value, createdAt],
    ) as Promise<Array<{ id: string }>>;

  let n = 0;
  const visit = async (staffId: string, total: number, completedAt: string) => {
    const id = randomUUID();
    const k = n++;
    await ds.query(
      `INSERT INTO appointments (id, "tenantId","branchId","customerId","staffId", start_at, end_at, completed_at,
                                 status, payment_status, total_amount, currency, booked_timezone)
       VALUES ($1,$2,$3,$4,$5, $6::timestamptz - ($7 * interval '1 hour') - interval '30 minutes',
               $6::timestamptz - ($7 * interval '1 hour'), $6::timestamptz,
               'COMPLETED','UNPAID',$8,'SAR','Asia/Riyadh')`,
      [
        id,
        T,
        ORACLE.branch.riyadh,
        ORACLE.customer.p1,
        staffId,
        completedAt,
        k,
        total,
      ],
    );
    await ds.query(
      `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId", price, duration_minutes)
       VALUES ($1,$2,$3,$4,30)`,
      [T, id, ORACLE.service.promo, total],
    );
    await recordSaleForCompletedVisit(ds, T, id, null);
    return id;
  };

  const entriesOf = (appointmentId: string) =>
    ds.query(
      `SELECT kind, amount FROM compensation_entries WHERE "appointmentId" = $1 ORDER BY kind, amount`,
      [appointmentId],
    ) as Promise<Array<{ kind: string; amount: string }>>;

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    const [tbl] = await ds.query(
      `SELECT count(*)::int AS c FROM information_schema.tables WHERE table_name = 'compensation_agreements'`,
    );
    if (!tbl.c) {
      infraUnavailable('Postgres migrated to Compensation');
      return;
    }
    available = true;
    await removeFinanceOracle(ds);
    await seedFinanceOracle(ds);
    // Go-live at 22:00 UTC on 5 March = 01:00 on 6 March in the clinic (Asia/Riyadh): the
    // version starts on the clinic-LOCAL date.
    await ds.query(
      `INSERT INTO tenant_finance_settings ("tenantId","treasury_tracking_started_at","compensation_tracking_started_at")
       VALUES ($1,'2026-01-01T00:00:00Z','2026-03-05T22:00:00Z')
       ON CONFLICT ("tenantId") DO UPDATE SET compensation_tracking_started_at = '2026-03-05T22:00:00Z'`,
      [T],
    );
  }, 120_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      if (available) await removeFinanceOracle(ds);
      await ds.destroy();
    }
  });

  it_(
    'dry run writes nothing; the latest rule per scope wins and every conflict is listed (T7)',
    async () => {
      const dr = await mkDoctor('rules');
      const [older] = await rule(
        dr,
        'PERCENT',
        20,
        null,
        '2026-02-01T00:00:00Z',
      );
      const [newer] = await rule(
        dr,
        'PERCENT',
        30,
        null,
        '2026-02-15T00:00:00Z',
      );
      await rule(
        dr,
        'FIXED',
        100,
        ORACLE.service.plain,
        '2026-02-10T00:00:00Z',
      );
      const withAgreement = await mkDoctor('has-agreement');
      await rule(withAgreement, 'PERCENT', 10, null, '2026-02-01T00:00:00Z');
      await ds.query(
        `INSERT INTO compensation_agreements ("tenantId","staffId","effective_from","currency","source")
       VALUES ($1,$2,'2026-03-06','SAR','MANUAL')`,
        [T, withAgreement],
      );

      const dry = await migrateCommissionAgreements(ds, {
        apply: false,
        tenant: T,
      });
      expect(dry).toMatchObject({
        doctors: 1,
        alreadyHaveAgreement: 1,
        created: 0,
      });
      expect(dry.conflicts).toEqual([
        {
          tenantId: T,
          staffId: dr,
          scope: 'DEFAULT',
          chosenRuleId: newer.id,
          ignoredRuleIds: [older.id],
        },
      ]);
      const [{ c }] = await ds.query(
        `SELECT count(*)::int AS c FROM compensation_agreements WHERE "staffId" = $1`,
        [dr],
      );
      expect(c).toBe(0);

      const applied = await migrateCommissionAgreements(ds, {
        apply: true,
        tenant: T,
      });
      expect(applied.created).toBe(1);
      const [ag] = await ds.query(
        `SELECT id, effective_from, source, currency FROM compensation_agreements WHERE "staffId" = $1`,
        [dr],
      );
      expect(ag.source).toBe('MIGRATED');
      expect(
        typeof ag.effective_from === 'string'
          ? ag.effective_from.slice(0, 10)
          : `${ag.effective_from.getFullYear()}-${String(ag.effective_from.getMonth() + 1).padStart(2, '0')}-${String(ag.effective_from.getDate()).padStart(2, '0')}`,
      ).toBe('2026-03-06'); // the clinic-local date of the go-live
      const terms = await ds.query(
        `SELECT scope, "serviceId", kind, value FROM compensation_agreement_terms WHERE "agreementId" = $1 ORDER BY scope`,
        [ag.id],
      );
      expect(
        terms.map((t: { scope: string; kind: string; value: string }) => [
          t.scope,
          t.kind,
          Number(t.value),
        ]),
      ).toEqual([
        ['DEFAULT', 'PERCENT', 30],
        ['SERVICE', 'FIXED_PER_LINE', 100],
      ]);
      const [tr] = await ds.query(
        `SELECT to_status, actor_user_id FROM finance_state_transitions
        WHERE "tenantId" = $1 AND entity_type = 'compensation_agreement' AND entity_id = $2`,
        [T, ag.id],
      );
      expect(tr).toMatchObject({ to_status: 'CREATED', actor_user_id: null });

      // A second apply writes nothing (the doctor now has an agreement).
      const again = await migrateCommissionAgreements(ds, {
        apply: true,
        tenant: T,
      });
      expect(again.created).toBe(0);
      expect(again.doctors).toBe(0);
    },
  );

  it_(
    'catch-up records visits completed before an agreement existed, with their sales refunds, once',
    async () => {
      const dr = await mkDoctor('catchup');
      await rule(dr, 'PERCENT', 30, null, '2026-02-01T00:00:00Z');
      const bare = await mkDoctor('catchup-bare'); // no rules, no agreement
      // Completed after the go-live, BEFORE any agreement existed: no entry was written.
      const v = await visit(dr, 400, '2026-10-10T09:30:00Z');
      const vBare = await visit(bare, 400, '2026-10-10T09:30:00Z');
      const pay = randomUUID();
      await ds.query(
        `INSERT INTO payments (id, "tenantId","branchId","appointmentId","customerId", amount, refunded_amount,
                             platform_fee, status, purpose, currency, gateway, payment_method, paid_at, created_at)
       VALUES ($1,$2,$3,$4,$5,400,200,0,'PARTIALLY_REFUNDED','BOOKING','SAR','counter','cash','2026-10-10T09:00:00Z','2026-10-10T09:00:00Z')`,
        [pay, T, ORACLE.branch.riyadh, v, ORACLE.customer.p1],
      );
      await ds.query(
        `INSERT INTO refunds (id, "tenantId","paymentId", amount, status, created_at, completed_at, invoice_effect)
       VALUES ($1,$2,$3,200,'SUCCEEDED','2026-10-12T09:00:00Z','2026-10-12T09:00:00Z','CREDIT')`,
        [randomUUID(), T, pay],
      );

      await migrateCommissionAgreements(ds, { apply: true, tenant: T });

      const dry = await catchUpCompensation(ds, { apply: false, tenant: T });
      expect(dry.recorded).toBe(0);
      expect(dry.visits).toBeGreaterThanOrEqual(1);
      expect(dry.skipped.NO_AGREEMENT).toBeGreaterThanOrEqual(1); // the bare doctor
      expect(await entriesOf(v)).toHaveLength(0);

      const applied = await catchUpCompensation(ds, { apply: true, tenant: T });
      expect(applied.recorded).toBeGreaterThanOrEqual(1);
      expect(applied.deductions).toBe(1);
      expect(
        (await entriesOf(v)).map((e) => [e.kind, Number(e.amount)]),
      ).toEqual([
        ['EARNED', 120],
        ['REFUND_DEDUCTION', -60], // the 200 sales refund of the 400 visit, replayed after the earning
      ]);
      expect(await entriesOf(vBare)).toHaveLength(0);

      // Same source keys as the live hook: a second apply records nothing more for the covered visit.
      const second = await catchUpCompensation(ds, { apply: true, tenant: T });
      expect(second.recorded).toBe(0);
      expect(await entriesOf(v)).toHaveLength(2);
    },
  );

  it_('rejects a malformed --tenant before touching anything', async () => {
    await expect(
      migrateCommissionAgreements(ds, {
        apply: true,
        tenant: "x'; DROP TABLE users;--",
      }),
    ).rejects.toThrow(/--tenant must be a UUID/);
    await expect(
      catchUpCompensation(ds, { apply: true, tenant: 'nope' }),
    ).rejects.toThrow(/--tenant must be a UUID/);
  });
});
