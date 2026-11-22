/**
 * Spec 018 slice 1 — the finance-periods LEAF files checked against REAL
 * Postgres (the mocked unit specs prove the logic; this proves the SQL, the
 * trigger, the advisory lock and the transaction behaviour).
 *
 * Creates one throwaway tenant and removes everything it made. The append-only
 * trigger blocks deleting transition rows, so cleanup runs under
 * `session_replication_role = replica` (needs a superuser — true for a scratch
 * database; if it is refused the rows are simply left behind).
 *
 * Needs a migrated Postgres reachable through `SeedDataSource` (`DATABASE_URL`)
 * — NEVER point it at the dev or production database.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { TenantApprovalStatus } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { infraUnavailable } from '../../../test/utils/require-infra';
import {
  countQueries,
  expectQueryBudget,
} from '../../../test/helpers/query-budget';
import { assertApprovalAllowed } from './approval-policy';
import { readClosedSnapshot } from './closed-snapshot';
import { readFinanceSettings } from './finance-settings';
import { recordTransition } from './finance-transitions';
import { assertFinancialDateOpen, lockPeriodExclusive } from './period-lock';

describe('finance-periods leaf files — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let tenantId = '';
  const userIds: string[] = [];
  const PERMISSION = 'payments.manage'; // held by `manager` after FinanceFoundation

  const insertUser = async (suffix: string, active = true): Promise<string> => {
    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active, "tenantId")
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [
        `fin-${suffix}-${randomUUID().slice(0, 6)}@example.test`,
        `Fin ${suffix}`,
        active,
        tenantId,
      ],
    );
    userIds.push(u.id);
    await ds.query(
      `INSERT INTO user_roles ("userId", "roleId")
       SELECT $1, r.id FROM roles r WHERE r.slug = 'manager' AND r."tenantId" IS NULL`,
      [u.id],
    );
    return u.id;
  };

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    const [reg] = await ds.query(
      `SELECT to_regclass('public.financial_periods') AS t`,
    );
    if (!reg.t) {
      infraUnavailable('Postgres with the FinanceFoundation migration applied');
      return;
    }
    available = true;
    const suffix = randomUUID().slice(0, 8);
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, $4, true, now() at time zone 'utc') RETURNING id`,
      [
        `Finance leaf ${suffix}`,
        `fin-leaf-${suffix}`,
        `fin-leaf-${suffix}@example.test`,
        TenantApprovalStatus.APPROVED,
      ],
    );
    tenantId = t.id;
  });

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    if (tenantId) {
      const qr = ds.createQueryRunner();
      await qr.connect();
      try {
        await qr.startTransaction();
        await qr.query(`SET LOCAL session_replication_role = replica`);
        await qr.query(
          `DELETE FROM finance_state_transitions WHERE "tenantId" = $1`,
          [tenantId],
        );
        await qr.query(`DELETE FROM financial_periods WHERE "tenantId" = $1`, [
          tenantId,
        ]);
        await qr.query(
          `DELETE FROM tenant_finance_settings WHERE "tenantId" = $1`,
          [tenantId],
        );
        if (userIds.length) {
          await qr.query(
            `DELETE FROM user_roles WHERE "userId" = ANY($1::uuid[])`,
            [userIds],
          );
          await qr.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
            userIds,
          ]);
        }
        await qr.query(`DELETE FROM tenants WHERE id = $1`, [tenantId]);
        await qr.commitTransaction();
      } catch {
        if (qr.isTransactionActive) await qr.rollbackTransaction();
      } finally {
        await qr.release();
      }
    }
    await ds.destroy();
  });

  const guard = (name: string, fn: () => Promise<void>) =>
    it(name, async () => {
      if (!available) return;
      await fn();
    });

  describe('readFinanceSettings', () => {
    guard(
      'creates the row lazily: treasury and compensation track from the tenant creation (both released)',
      async () => {
        await ds.query(
          `DELETE FROM tenant_finance_settings WHERE "tenantId" = $1`,
          [tenantId],
        );
        const s = await readFinanceSettings(ds.manager, tenantId);
        // Compared in SQL: `tenants.created_at` is a zone-less timestamp, so parsing it in JS would depend on the machine zone.
        const [same] = await ds.query(
          `SELECT (s."treasury_tracking_started_at" = t."created_at") AS same
             FROM tenant_finance_settings s JOIN tenants t ON t.id = s."tenantId"
            WHERE s."tenantId" = $1`,
          [tenantId],
        );
        expect(s.treasuryTrackingStartedAt).not.toBeNull();
        expect(same.same).toBe(true);
        expect(s.compensationTrackingStartedAt).not.toBeNull(); // slice 6 released
        expect(s.receptionistExpenseLimit).toBe(0);
      },
    );

    guard('answers in ONE statement once the row exists', async () => {
      await expectQueryBudget(
        ds,
        () => readFinanceSettings(ds.manager, tenantId),
        1,
      );
    });

    guard('concurrent first reads create exactly one row', async () => {
      await ds.query(
        `DELETE FROM tenant_finance_settings WHERE "tenantId" = $1`,
        [tenantId],
      );
      await Promise.all(
        Array.from({ length: 8 }, () =>
          readFinanceSettings(ds.manager, tenantId),
        ),
      );
      const [{ c }] = await ds.query(
        `SELECT count(*)::int AS c FROM tenant_finance_settings WHERE "tenantId" = $1`,
        [tenantId],
      );
      expect(c).toBe(1);
    });

    guard('refuses a tenant that does not exist', async () => {
      await expect(
        readFinanceSettings(ds.manager, randomUUID()),
      ).rejects.toThrow(/not found/);
    });
  });

  describe('recordTransition', () => {
    guard(
      'is written in the caller transaction: committed with it, rolled back with it',
      async () => {
        const kept = randomUUID();
        const lost = randomUUID();
        await ds.transaction(async (m) => {
          await recordTransition(m, tenantId, {
            entityType: 'expense',
            entityId: kept,
            fromStatus: null,
            toStatus: 'POSTED',
            actorId: null,
          });
        });
        await expect(
          ds.transaction(async (m) => {
            await recordTransition(m, tenantId, {
              entityType: 'expense',
              entityId: lost,
              fromStatus: null,
              toStatus: 'POSTED',
              actorId: null,
            });
            throw new Error('business failure after the audit row');
          }),
        ).rejects.toThrow(/business failure/);
        const rows = await ds.query(
          `SELECT entity_id FROM finance_state_transitions WHERE "tenantId" = $1 AND entity_id = ANY($2::uuid[])`,
          [tenantId, [kept, lost]],
        );
        expect(rows.map((r: { entity_id: string }) => r.entity_id)).toEqual([
          kept,
        ]);
      },
    );

    guard(
      'stores the self-approval flag and metadata, and the row is immutable',
      async () => {
        const entityId = randomUUID();
        const id = await ds.transaction((m) =>
          recordTransition(m, tenantId, {
            entityType: 'treasury_adjustment',
            entityId,
            fromStatus: 'PROPOSED',
            toStatus: 'APPROVED',
            actorId: randomUUID(),
            selfApproval: true,
            reason: 'sole owner',
            metadata: { amount: -20 },
          }),
        );
        const [row] = await ds.query(
          `SELECT * FROM finance_state_transitions WHERE id = $1`,
          [id],
        );
        expect(row.self_approval).toBe(true);
        expect(row.metadata).toEqual({ amount: -20 });
        const qr = ds.createQueryRunner();
        await qr.connect();
        try {
          await qr.query(`SET session_replication_role = DEFAULT`);
          await expect(
            qr.query(
              `UPDATE finance_state_transitions SET reason = 'x' WHERE id = $1`,
              [id],
            ),
          ).rejects.toThrow(/append-only/);
          await expect(
            qr.query(`DELETE FROM finance_state_transitions WHERE id = $1`, [
              id,
            ]),
          ).rejects.toThrow(/append-only/);
        } finally {
          await qr.release();
        }
      },
    );

    guard(
      'a transition with sensitive metadata is refused before any SQL runs',
      async () => {
        const { statements } = await countQueries(ds, async () => {
          await expect(
            recordTransition(ds.manager, tenantId, {
              entityType: 'expense',
              entityId: randomUUID(),
              fromStatus: null,
              toStatus: 'POSTED',
              actorId: null,
              metadata: { payeeIban: 'SA0000' },
            }),
          ).rejects.toThrow(/sensitive/);
        });
        expect(statements).toHaveLength(0);
      },
    );
  });

  describe('assertFinancialDateOpen', () => {
    beforeAll(async () => {
      if (!available) return;
      for (const period of ['2026-09', '2026-10']) {
        await ds.query(
          `INSERT INTO financial_periods ("tenantId", period, status, snapshot, closed_at)
           VALUES ($1, $2, 'CLOSED', '{"netSales":100}', now())`,
          [tenantId, period],
        );
      }
    });

    guard(
      'passes an open month; refuses a closed one with 409 PERIOD_CLOSED',
      async () => {
        await expect(
          assertFinancialDateOpen(ds.manager, tenantId, '2026-11-18'),
        ).resolves.toEqual({ date: '2026-11-18', originalDate: null });
        const err = await assertFinancialDateOpen(
          ds.manager,
          tenantId,
          '2026-10-31',
        ).catch((e: unknown) => e);
        expect((err as AppError).code).toBe(ErrorCode.PERIOD_CLOSED);
      },
    );

    guard(
      'shift moves a closed date to the first open month and keeps the original',
      async () => {
        await expect(
          assertFinancialDateOpen(ds.manager, tenantId, '2026-09-15', 'shift'),
        ).resolves.toEqual({
          date: '2026-11-01',
          originalDate: '2026-09-15',
        });
      },
    );

    guard('a REOPENED month is open for writes', async () => {
      await ds.query(
        `UPDATE financial_periods SET status = 'REOPENED' WHERE "tenantId" = $1 AND period = '2026-10'`,
        [tenantId],
      );
      await expect(
        assertFinancialDateOpen(ds.manager, tenantId, '2026-10-31'),
      ).resolves.toEqual({ date: '2026-10-31', originalDate: null });
      await ds.query(
        `UPDATE financial_periods SET status = 'CLOSED' WHERE "tenantId" = $1 AND period = '2026-10'`,
        [tenantId],
      );
    });

    guard('costs two statements on the fast path', async () => {
      await expectQueryBudget(
        ds,
        () => assertFinancialDateOpen(ds.manager, tenantId, '2026-11-18'),
        2,
      );
    });

    guard(
      'does not change lock_timeout for the rest of the caller transaction',
      async () => {
        await ds.transaction(async (m) => {
          const before = await m.query(`SHOW lock_timeout`);
          await assertFinancialDateOpen(m, tenantId, '2026-11-18');
          const after = await m.query(`SHOW lock_timeout`);
          expect(after).toEqual(before);
        });
      },
    );

    guard(
      'a writer arriving during a month close waits, then gets retryable 409 PERIOD_CLOSING',
      async () => {
        const closer = ds.createQueryRunner();
        await closer.connect();
        await closer.startTransaction();
        try {
          await lockPeriodExclusive(closer.manager, tenantId, '2026-11');
          const err = await assertFinancialDateOpen(
            ds.manager,
            tenantId,
            '2026-11-05',
            'refuse',
            { waitMs: 250, pollMs: 25 },
          ).catch((e: unknown) => e);
          expect((err as AppError).code).toBe(ErrorCode.PERIOD_CLOSING);
          expect((err as AppError).statusCode).toBe(409);
          // another month is unaffected
          await expect(
            assertFinancialDateOpen(ds.manager, tenantId, '2026-12-05'),
          ).resolves.toBeDefined();
        } finally {
          await closer.rollbackTransaction();
          await closer.release();
        }
        await expect(
          assertFinancialDateOpen(ds.manager, tenantId, '2026-11-05'),
        ).resolves.toBeDefined();
      },
    );

    guard(
      'a writer that was waiting proceeds as soon as the close commits',
      async () => {
        const closer = ds.createQueryRunner();
        await closer.connect();
        await closer.startTransaction();
        await lockPeriodExclusive(closer.manager, tenantId, '2026-11');
        const writer = assertFinancialDateOpen(
          ds.manager,
          tenantId,
          '2026-11-05',
          'refuse',
          { waitMs: 3000, pollMs: 20 },
        );
        setTimeout(
          () => void closer.commitTransaction().then(() => closer.release()),
          150,
        );
        await expect(writer).resolves.toEqual({
          date: '2026-11-05',
          originalDate: null,
        });
      },
    );

    guard(
      'shared locks never block each other (many concurrent writers)',
      async () => {
        const results = await Promise.all(
          Array.from({ length: 10 }, () =>
            ds.transaction((m) =>
              assertFinancialDateOpen(m, tenantId, '2026-12-01'),
            ),
          ),
        );
        expect(results).toHaveLength(10);
      },
    );
  });

  describe('readClosedSnapshot', () => {
    guard('returns a CLOSED month and null for an open one', async () => {
      await expect(
        readClosedSnapshot(ds.manager, tenantId, '2026-09'),
      ).resolves.toMatchObject({
        period: '2026-09',
        snapshot: { netSales: 100 },
      });
      await expect(
        readClosedSnapshot(ds.manager, tenantId, '2026-12'),
      ).resolves.toBeNull();
    });
  });

  describe('assertApprovalAllowed', () => {
    guard(
      'two holders → 403; a sole active holder → allowed and flagged; one statement',
      async () => {
        const a = await insertUser('a');
        const b = await insertUser('b');
        const err = await assertApprovalAllowed(
          ds.manager,
          tenantId,
          a,
          a,
          PERMISSION,
        ).catch((e: unknown) => e);
        expect((err as AppError).code).toBe(
          ErrorCode.SELF_APPROVAL_NOT_ALLOWED,
        );
        expect((err as AppError).statusCode).toBe(403);

        // b is deactivated → a is now the only ACTIVE holder.
        await ds.query(`UPDATE users SET is_active = false WHERE id = $1`, [b]);
        const decision = await expectQueryBudget(
          ds,
          () => assertApprovalAllowed(ds.manager, tenantId, a, a, PERMISSION),
          1,
        );
        expect(decision).toEqual({ selfApproval: true });

        // a soft-deleted second holder does not count either
        const c = await insertUser('c');
        await ds.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [
          c,
        ]);
        await expect(
          assertApprovalAllowed(ds.manager, tenantId, a, a, PERMISSION),
        ).resolves.toEqual({ selfApproval: true });
      },
    );

    guard("another tenant's holders never count", async () => {
      const suffix = randomUUID().slice(0, 8);
      const [other] = await ds.query(
        `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
         VALUES ($1, $2, $3, $4, true, now() at time zone 'utc') RETURNING id`,
        [
          `Other ${suffix}`,
          `fin-other-${suffix}`,
          `o-${suffix}@example.test`,
          TenantApprovalStatus.APPROVED,
        ],
      );
      const [u] = await ds.query(
        `INSERT INTO users (email, full_name, is_active, "tenantId") VALUES ($1, 'Other holder', true, $2) RETURNING id`,
        [`other-${suffix}@example.test`, other.id],
      );
      await ds.query(
        `INSERT INTO user_roles ("userId","roleId") SELECT $1, r.id FROM roles r WHERE r.slug='manager' AND r."tenantId" IS NULL`,
        [u.id],
      );
      try {
        const sole = userIds[0];
        await expect(
          assertApprovalAllowed(ds.manager, tenantId, sole, sole, PERMISSION),
        ).resolves.toEqual({ selfApproval: true });
      } finally {
        await ds.query(`DELETE FROM user_roles WHERE "userId" = $1`, [u.id]);
        await ds.query(`DELETE FROM users WHERE id = $1`, [u.id]);
        await ds.query(`DELETE FROM tenants WHERE id = $1`, [other.id]);
      }
    });
  });
});
