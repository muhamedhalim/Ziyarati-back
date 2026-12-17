/**
 * Cash register shifts against REAL Postgres: the shift lifecycle, the server-side
 * expected balance and variance, ownership / visibility rules, branch and clinic
 * isolation, the database guards (one open shift per cash box and per user, no
 * change to the opening, no cash against a closed shift) and concurrent opens.
 * Needs a migrated Postgres via `SeedDataSource` (`DATABASE_URL`) — never the dev
 * or production database.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { TenantApprovalStatus } from '../../entities/enums';
import { infraUnavailable } from '../../../test/utils/require-infra';
import { AppError, ErrorCode } from '../../common/errors';
import type {
  BranchScope,
  BranchScopeService,
} from '../../core/branch-scope/branch-scope.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import type { ActivityAuditService } from '../activity-log/activity-audit.service';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { readFinanceSettings } from '../finance-periods/finance-settings';
import { queryShiftPosition } from './cash-position';
import { CashShiftService } from './cash-shift.service';
import { ensureCashBox, type TreasuryAccountRef } from './treasury-accounts';
import {
  recordTreasuryMovement,
  type TreasuryMovementInput,
} from './treasury-movements';
import { TreasuryQueryService } from './treasury-query.service';

const RECEPTIONIST_PERMS = [
  PERMISSION.CASH_SHIFT_OPERATE,
  PERMISSION.CASH_CLOSE_SUBMIT,
  PERMISSION.PAYMENTS_READ,
  PERMISSION.INVOICES_READ,
  PERMISSION.REFUNDS_MANAGE,
];
const OWNER_PERMS = [
  PERMISSION.CASH_SHIFT_OPERATE,
  PERMISSION.CASH_SHIFT_READ,
  PERMISSION.CASH_SHIFT_MANAGE,
  PERMISSION.TREASURY_READ,
  PERMISSION.TREASURY_MANAGE,
];
const BRANCH_MANAGER_PERMS = [
  PERMISSION.CASH_SHIFT_OPERATE,
  PERMISSION.CASH_SHIFT_READ,
  PERMISSION.TREASURY_READ,
];

describe('cash register shifts — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let service: CashShiftService;
  const audits: Array<{ action: string; entityId?: string | null }> = [];

  /** Two clinics; clinic A has two branches. */
  const A = { tenantId: '', branch1: '', branch2: '' };
  const B = { tenantId: '', branch1: '' };
  let boxA1: TreasuryAccountRef;
  let boxA2: TreasuryAccountRef;
  let boxB1: TreasuryAccountRef;
  /** Branch memberships (what `getMembershipBranchIds` returns). */
  const memberships = new Map<string, string[]>();
  let owner: AuthenticatedUser;
  let recep1: AuthenticatedUser;
  let recep2: AuthenticatedUser;
  let recepBranch2: AuthenticatedUser;
  let branchManager2: AuthenticatedUser;
  let ownerB: AuthenticatedUser;
  let seq = 0;

  const guard = (name: string, fn: () => Promise<void>) =>
    it(name, async () => {
      if (!available) return;
      await fn();
    });

  const key = () => `shift-test-${randomUUID()}`;

  const insertTenant = async (label: string) => {
    const suffix = randomUUID().slice(0, 8);
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1,$2,$3,$4,true, now() at time zone 'utc') RETURNING id`,
      [
        `shift ${label} ${suffix}`,
        `shift-${label}-${suffix}`,
        `shift-${label}-${suffix}@example.test`,
        TenantApprovalStatus.APPROVED,
      ],
    );
    await readFinanceSettings(ds.manager, t.id);
    await ds.query(
      `UPDATE tenant_finance_settings SET treasury_tracking_started_at = '2026-01-01T00:00:00Z' WHERE "tenantId" = $1`,
      [t.id],
    );
    await ds.query(
      `INSERT INTO tenant_settings ("tenant_id", "currency") VALUES ($1, 'SAR')
       ON CONFLICT ("tenant_id") DO UPDATE SET "currency" = 'SAR'`,
      [t.id],
    );
    return t.id as string;
  };
  const insertBranch = async (tenantId: string, name: string) => {
    const [{ id }] = await ds.query(
      `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1,$2,'Asia/Riyadh',true) RETURNING id`,
      [tenantId, name],
    );
    return id as string;
  };
  const insertUser = async (
    tenantId: string,
    name: string,
    permissions: string[],
    branches: string[],
    roles: string[],
  ): Promise<AuthenticatedUser> => {
    const [{ id }] = await ds.query(
      `INSERT INTO users (email, full_name, is_active, "tenantId") VALUES ($1,$2,true,$3) RETURNING id`,
      [`${randomUUID().slice(0, 8)}@shift.test`, name, tenantId],
    );
    memberships.set(id, branches);
    return {
      id,
      tenantId,
      roles,
      permissions,
    } as unknown as AuthenticatedUser;
  };

  /** A cash movement in a cash box, exactly as a counter payment / refund writes it. */
  const move = (
    account: TreasuryAccountRef,
    over: Partial<TreasuryMovementInput> & {
      direction: 'IN' | 'OUT';
      amountCents: number;
    },
  ) =>
    ds.transaction((m) =>
      recordTreasuryMovement(m, {
        account,
        currency: 'SAR',
        category:
          over.direction === 'IN' ? 'PATIENT_COLLECTION' : 'PATIENT_REFUND',
        sourceType: 'payment',
        sourceId: null,
        sourceKey: `shift:${account.tenantId}:${++seq}:${randomUUID()}`,
        paymentMethod: 'cash',
        ...over,
      }),
    );

  const expectCode = async (p: Promise<unknown>, code: ErrorCode) => {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(code);
  };

  /** Closes every open shift of a clinic so tests do not depend on each other. */
  const closeAllOpen = async (tenantId: string) => {
    const rows = (await ds.query(
      `SELECT id FROM cash_register_shifts WHERE "tenantId" = $1 AND status = 'OPEN'`,
      [tenantId],
    )) as Array<{ id: string }>;
    for (const r of rows) {
      const [pos] = await ds.query(
        `SELECT opening_amount FROM cash_register_shifts WHERE id = $1`,
        [r.id],
      );
      const p = await queryShiftPosition(
        ds.manager,
        tenantId,
        r.id,
        Math.round(Number(pos.opening_amount) * 100),
      );
      await service.close(
        tenantId,
        r.id,
        { countedAmount: (p.expectedCents / 100).toFixed(2) },
        { key: key(), user: tenantId === A.tenantId ? owner : ownerB },
      );
    }
  };

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
      available = true;
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    A.tenantId = await insertTenant('a');
    A.branch1 = await insertBranch(A.tenantId, 'A Branch 1');
    A.branch2 = await insertBranch(A.tenantId, 'A Branch 2');
    B.tenantId = await insertTenant('b');
    B.branch1 = await insertBranch(B.tenantId, 'B Branch 1');
    boxA1 = await ds.transaction((m) =>
      ensureCashBox(m, A.tenantId, A.branch1, 'SAR'),
    );
    boxA2 = await ds.transaction((m) =>
      ensureCashBox(m, A.tenantId, A.branch2, 'SAR'),
    );
    boxB1 = await ds.transaction((m) =>
      ensureCashBox(m, B.tenantId, B.branch1, 'SAR'),
    );

    owner = await insertUser(A.tenantId, 'Owner A', OWNER_PERMS, [], ['owner']);
    recep1 = await insertUser(
      A.tenantId,
      'Reception One',
      RECEPTIONIST_PERMS,
      [A.branch1],
      ['receptionist'],
    );
    recep2 = await insertUser(
      A.tenantId,
      'Reception Two',
      RECEPTIONIST_PERMS,
      [A.branch1],
      ['receptionist'],
    );
    recepBranch2 = await insertUser(
      A.tenantId,
      'Reception Branch 2',
      RECEPTIONIST_PERMS,
      [A.branch2],
      ['receptionist'],
    );
    branchManager2 = await insertUser(
      A.tenantId,
      'Branch Manager 2',
      BRANCH_MANAGER_PERMS,
      [A.branch2],
      ['branch_manager'],
    );
    ownerB = await insertUser(B.tenantId, 'Owner B', OWNER_PERMS, [], ['owner']);

    // Owner-level callers see their clinic wide; everyone else their memberships.
    const branchScope = {
      resolve: (_t: string, user: AuthenticatedUser): Promise<BranchScope> =>
        Promise.resolve(
          user.roles.includes('branch_manager')
            ? { branchIds: memberships.get(user.id) ?? [] }
            : { branchIds: null },
        ),
      getMembershipBranchIds: (_t: string, userId: string) =>
        Promise.resolve(memberships.get(userId) ?? []),
      isAllowed: (scope: BranchScope, branchId: string | null | undefined) =>
        scope.branchIds === null ||
        (!!branchId && scope.branchIds.includes(branchId)),
    } as unknown as BranchScopeService;
    const activity = {
      record: (e: { action: string; entityId?: string | null }) => {
        audits.push({ action: e.action, entityId: e.entityId });
        return Promise.resolve();
      },
    } as unknown as ActivityAuditService;
    service = new CashShiftService(
      ds,
      branchScope,
      new TreasuryQueryService(ds, branchScope),
      activity,
    );
  }, 120_000);

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    const qr = ds.createQueryRunner();
    await qr.connect();
    try {
      await qr.startTransaction();
      await qr.query(`SET LOCAL session_replication_role = replica`);
      for (const tenantId of [A.tenantId, B.tenantId]) {
        for (const sql of [
          `DELETE FROM finance_state_transitions WHERE "tenantId"=$1`,
          `DELETE FROM treasury_movements WHERE "tenantId"=$1`,
          `DELETE FROM cash_shift_variance_reasons WHERE "tenantId"=$1`,
          `DELETE FROM cash_register_shifts WHERE "tenantId"=$1`,
          `DELETE FROM tenant_finance_settings WHERE "tenantId"=$1`,
          `DELETE FROM treasury_accounts WHERE "tenantId"=$1`,
          `DELETE FROM financial_periods WHERE "tenantId"=$1`,
          `DELETE FROM users WHERE "tenantId"=$1`,
          `DELETE FROM branches WHERE "tenantId"=$1`,
          `DELETE FROM tenant_settings WHERE "tenant_id"=$1`,
          `DELETE FROM tenants WHERE id=$1`,
        ]) {
          await qr.query(sql, [tenantId]);
        }
      }
      await qr.commitTransaction();
    } catch {
      if (qr.isTransactionActive) await qr.rollbackTransaction();
    } finally {
      await qr.release();
    }
    await ds.destroy();
  });

  afterEach(async () => {
    if (!available) return;
    await closeAllOpen(A.tenantId);
    await closeAllOpen(B.tenantId);
  });

  describe('opening and closing', () => {
    guard(
      'open 500 → cash in 1,200 → refund 300 → close at 1,350: expected 1,400 and a -50 variance, all server-computed',
      async () => {
        await move(boxA1, { direction: 'IN', amountCents: 20_000 }); // before the shift: not part of it
        const opened = await service.open(
          A.tenantId,
          { accountId: boxA1.id, openingAmount: '500.00' },
          { key: key(), user: recep1 },
        );
        expect(opened.status).toBe('OPEN');
        expect(opened.openingAmount).toBe(500);
        expect(opened.openedByUserId).toBe(recep1.id);
        expect(opened.openedByName).toBe('Reception One');
        expect(opened.branchId).toBe(A.branch1);
        // the ledger balance at open is recorded beside the count
        expect(opened.systemBalanceAtOpen).toBeGreaterThanOrEqual(200);

        await move(boxA1, {
          direction: 'IN',
          amountCents: 70_000,
          createdByUserId: recep1.id,
        });
        await move(boxA1, {
          direction: 'IN',
          amountCents: 50_000,
          createdByUserId: owner.id,
        });
        await move(boxA1, {
          direction: 'OUT',
          amountCents: 30_000,
          createdByUserId: recep1.id,
        });
        // a book correction is NOT drawer cash: never stamped on the shift
        await move(boxA1, {
          direction: 'IN',
          amountCents: 9_900,
          category: 'ADJUSTMENT',
          sourceType: 'adjustment',
          reason: 'book fix',
        });
        // another branch's cash box never reaches this shift
        await move(boxA2, { direction: 'IN', amountCents: 77_700 });

        const current = await service.current(A.tenantId, recep1);
        expect(current.shift?.id).toBe(opened.id);
        expect(current.shift?.expectedAmount).toBe(1_400);
        expect(current.shift?.cashIn).toBe(1_200);
        expect(current.shift?.cashOut).toBe(300);
        expect(current.canOpen).toBe(false);

        // a variance needs a note (and nothing is written without one)
        await expectCode(
          service.close(
            A.tenantId,
            opened.id,
            { countedAmount: '1350.00' },
            { key: key(), user: recep1 },
          ),
          ErrorCode.REASON_REQUIRED,
        );
        const closed = await service.close(
          A.tenantId,
          opened.id,
          { countedAmount: '1350.00', note: 'short 50 — change given twice' },
          { key: key(), user: recep1 },
        );
        expect(closed.status).toBe('CLOSED');
        expect(closed.expectedAmount).toBe(1_400);
        expect(closed.countedAmount).toBe(1_350);
        expect(closed.difference).toBe(-50);
        expect(closed.closedByUserId).toBe(recep1.id);
        expect(closed.closedOnBehalf).toBe(false);

        // the detail lists every cash movement and WHO recorded it, plus the open/close history
        const detail = await service.detail(A.tenantId, owner, opened.id);
        expect(detail.movements).toHaveLength(3);
        expect(detail.movements.map((m) => m.recordedByName).sort()).toEqual(
          ['Owner A', 'Reception One', 'Reception One'].sort(),
        );
        expect(detail.history.map((h) => h.toStatus)).toEqual([
          'OPEN',
          'CLOSED',
        ]);
        expect(detail.history[0].actorName).toBe('Reception One');
        expect(audits.map((a) => a.action)).toEqual(
          expect.arrayContaining([
            'finance.cash_shift.opened',
            'finance.cash_shift.closed',
          ]),
        );
      },
    );

    guard('an exact count closes without a note (difference 0)', async () => {
      const s = await service.open(
        A.tenantId,
        { accountId: boxA1.id, openingAmount: '100' },
        { key: key(), user: recep1 },
      );
      await move(boxA1, { direction: 'IN', amountCents: 2_550 });
      const closed = await service.close(
        A.tenantId,
        s.id,
        { countedAmount: '125.50' },
        { key: key(), user: recep1 },
      );
      expect(closed.difference).toBe(0);
      expect(closed.expectedAmount).toBe(125.5);
    });

    guard('opening and closing are idempotent per Idempotency-Key', async () => {
      const k = key();
      const a = await service.open(
        A.tenantId,
        { accountId: boxA1.id, openingAmount: '10' },
        { key: k, user: recep1 },
      );
      const b = await service.open(
        A.tenantId,
        { accountId: boxA1.id, openingAmount: '10' },
        { key: k, user: recep1 },
      );
      expect(b.id).toBe(a.id);
      expect(b.replay).toBe(true);
      // same key, different payload → refused
      await expectCode(
        service.open(
          A.tenantId,
          { accountId: boxA1.id, openingAmount: '11' },
          { key: k, user: recep1 },
        ),
        ErrorCode.KEY_REUSED,
      );
      const ck = key();
      await service.close(
        A.tenantId,
        a.id,
        { countedAmount: '10' },
        { key: ck, user: recep1 },
      );
      const again = await service.close(
        A.tenantId,
        a.id,
        { countedAmount: '10' },
        { key: ck, user: recep1 },
      );
      expect(again.replay).toBe(true);
      // a NEW close of a closed shift is refused
      await expectCode(
        service.close(
          A.tenantId,
          a.id,
          { countedAmount: '10' },
          { key: key(), user: recep1 },
        ),
        ErrorCode.ALREADY_CLOSED,
      );
    });

    guard('opening is refused before treasury tracking has started', async () => {
      await ds.query(
        `UPDATE tenant_finance_settings SET treasury_tracking_started_at = NULL WHERE "tenantId" = $1`,
        [A.tenantId],
      );
      try {
        await expectCode(
          service.open(
            A.tenantId,
            { accountId: boxA1.id, openingAmount: '10' },
            { key: key(), user: recep1 },
          ),
          ErrorCode.INVALID_STATE,
        );
        const cur = await service.current(A.tenantId, recep1);
        expect(cur.trackingStarted).toBe(false);
        expect(cur.canOpen).toBe(false);
      } finally {
        await ds.query(
          `UPDATE tenant_finance_settings SET treasury_tracking_started_at = '2026-01-01T00:00:00Z' WHERE "tenantId" = $1`,
          [A.tenantId],
        );
      }
    });
  });

  describe('one active shift', () => {
    guard(
      'a second shift on the same cash box is refused, and a user cannot hold two shifts',
      async () => {
        const s = await service.open(
          A.tenantId,
          { accountId: boxA1.id, openingAmount: '0' },
          { key: key(), user: recep1 },
        );
        await expectCode(
          service.open(
            A.tenantId,
            { accountId: boxA1.id, openingAmount: '0' },
            { key: key(), user: recep2 },
          ),
          ErrorCode.CASH_SHIFT_ALREADY_OPEN,
        );
        await expectCode(
          service.open(
            A.tenantId,
            { accountId: boxA1.id, openingAmount: '0' },
            { key: key(), user: recep1 },
          ),
          ErrorCode.CASH_SHIFT_USER_HAS_OPEN,
        );
        // the owner (wide scope) may not hold a second shift on another box either
        const o = await service.open(
          A.tenantId,
          { accountId: boxA2.id, openingAmount: '0' },
          { key: key(), user: owner },
        );
        expect(o.branchId).toBe(A.branch2);
        const cur = await service.current(A.tenantId, recep2);
        expect(cur.shift).toBeNull();
        expect(cur.canOpen).toBe(false); // the only box of their branch is taken
        expect(cur.accounts[0].openShift?.id).toBe(s.id);
      },
    );

    guard(
      'ten concurrent opens on one cash box produce exactly ONE shift',
      async () => {
        const users = [recep1, recep2];
        const results = await Promise.allSettled(
          Array.from({ length: 10 }, (_, i) =>
            service.open(
              A.tenantId,
              { accountId: boxA1.id, openingAmount: '50' },
              { key: key(), user: users[i % 2] },
            ),
          ),
        );
        const ok = results.filter((r) => r.status === 'fulfilled');
        expect(ok).toHaveLength(1);
        for (const r of results) {
          if (r.status === 'rejected') {
            expect(r.reason).toBeInstanceOf(AppError);
            expect([
              ErrorCode.CASH_SHIFT_ALREADY_OPEN,
              ErrorCode.CASH_SHIFT_USER_HAS_OPEN,
            ]).toContain((r.reason as AppError).code);
          }
        }
        const [{ c }] = await ds.query(
          `SELECT COUNT(*)::int AS c FROM cash_register_shifts WHERE "accountId" = $1 AND status = 'OPEN'`,
          [boxA1.id],
        );
        expect(c).toBe(1);
      },
    );

    guard(
      'the database itself refuses a second OPEN row for a cash box (partial unique index)',
      async () => {
        await service.open(
          A.tenantId,
          { accountId: boxA1.id, openingAmount: '0' },
          { key: key(), user: recep1 },
        );
        await expect(
          ds.query(
            `INSERT INTO cash_register_shifts ("tenantId","branchId","accountId","opened_by_user_id",
               "opening_amount","system_balance_at_open","open_idempotency_key")
             VALUES ($1,$2,$3,$4,0,0,$5)`,
            [A.tenantId, A.branch1, boxA1.id, recep2.id, key()],
          ),
        ).rejects.toThrow(/UQ_cash_register_shifts_open_account/);
      },
    );
  });

  describe('database guards', () => {
    guard('the opening balance cannot be changed once open', async () => {
      const s = await service.open(
        A.tenantId,
        { accountId: boxA1.id, openingAmount: '300' },
        { key: key(), user: recep1 },
      );
      await expect(
        ds.query(
          `UPDATE cash_register_shifts SET opening_amount = 999 WHERE id = $1`,
          [s.id],
        ),
      ).rejects.toThrow(/opening of a shift cannot be changed/);
      await expect(
        ds.query(`DELETE FROM cash_register_shifts WHERE id = $1`, [s.id]),
      ).rejects.toThrow(/DELETE is not permitted/);
    });

    guard('a closed shift is frozen', async () => {
      const s = await service.open(
        A.tenantId,
        { accountId: boxA1.id, openingAmount: '0' },
        { key: key(), user: recep1 },
      );
      await service.close(
        A.tenantId,
        s.id,
        { countedAmount: '0' },
        { key: key(), user: recep1 },
      );
      await expect(
        ds.query(
          `UPDATE cash_register_shifts SET counted_amount = 5, difference = 5 WHERE id = $1`,
          [s.id],
        ),
      ).rejects.toThrow(/closed shift cannot be changed/);
    });

    guard(
      'only the decision on a variance may move on a closed shift, and only along its path; the reasons are append-only',
      async () => {
        const s = await service.open(
          A.tenantId,
          { accountId: boxA1.id, openingAmount: '10' },
          { key: key(), user: recep1 },
        );
        await service.close(
          A.tenantId,
          s.id,
          { countedAmount: '7', reasons: [{ amount: '3', reason: 'lost' }] },
          { key: key(), user: recep1 },
        );
        const set = (sql: string) =>
          ds.query(`UPDATE cash_register_shifts SET ${sql} WHERE id = $1`, [
            s.id,
          ]);
        const decided = `variance_decided_at = now(), variance_decided_by_user_id = '${owner.id}'`;
        await expect(
          set(`variance_status = 'APPROVED', ${decided}, difference = 0`),
        ).rejects.toThrow(/closed shift cannot be changed/);
        await expect(
          set(`variance_status = 'NONE', variance_round = 0`),
        ).rejects.toThrow(/closed shift cannot be changed/);
        // a decision without who and when
        await expect(set(`variance_status = 'APPROVED'`)).rejects.toThrow(
          /CHK_cash_register_shifts_variance/,
        );
        await set(`variance_status = 'APPROVED', ${decided}`);
        await expect(
          set(`variance_status = 'REJECTED', ${decided}`),
        ).rejects.toThrow(/closed shift cannot be changed/);
        await expect(
          ds.query(
            `UPDATE cash_shift_variance_reasons SET amount = 1 WHERE "shiftId" = $1`,
            [s.id],
          ),
        ).rejects.toThrow(/append-only/);
        await expect(
          ds.query(
            `DELETE FROM cash_shift_variance_reasons WHERE "shiftId" = $1`,
            [s.id],
          ),
        ).rejects.toThrow(/append-only/);
      },
    );

    guard(
      'no cash can be recorded against a closed shift; cash after the close is outside it',
      async () => {
        const s = await service.open(
          A.tenantId,
          { accountId: boxA1.id, openingAmount: '0' },
          { key: key(), user: recep1 },
        );
        await service.close(
          A.tenantId,
          s.id,
          { countedAmount: '0' },
          { key: key(), user: recep1 },
        );
        // a direct insert pointing at the closed shift is refused by the trigger
        await expect(
          ds.query(
            `INSERT INTO treasury_movements ("tenantId","accountId","branchId","direction","amount","currency",
               "category","occurred_at","business_date","source_type","source_key","shiftId")
             VALUES ($1,$2,$3,'IN',10,'SAR','PATIENT_COLLECTION',now(),current_date,'payment',$4,$5)`,
            [A.tenantId, boxA1.id, A.branch1, `x:${randomUUID()}`, s.id],
          ),
        ).rejects.toThrow(/shift .* is closed/);
        // the normal write path simply records it with no shift
        const mv = await move(boxA1, { direction: 'IN', amountCents: 1_000 });
        const [row] = await ds.query(
          `SELECT "shiftId" FROM treasury_movements WHERE id = $1`,
          [mv!.id],
        );
        expect(row.shiftId).toBeNull();
      },
    );

    guard(
      'a movement cannot point at another cash box’s shift',
      async () => {
        const s = await service.open(
          A.tenantId,
          { accountId: boxA1.id, openingAmount: '0' },
          { key: key(), user: recep1 },
        );
        await expect(
          ds.query(
            `INSERT INTO treasury_movements ("tenantId","accountId","branchId","direction","amount","currency",
               "category","occurred_at","business_date","source_type","source_key","shiftId")
             VALUES ($1,$2,$3,'IN',10,'SAR','PATIENT_COLLECTION',now(),current_date,'payment',$4,$5)`,
            [A.tenantId, boxA2.id, A.branch2, `x:${randomUUID()}`, s.id],
          ),
        ).rejects.toThrow(/does not belong to this cash box/);
      },
    );
  });

  describe('ownership, visibility and isolation', () => {
    guard(
      'a receptionist cannot close a colleague’s shift; the owner can, flagged as on behalf',
      async () => {
        const s = await service.open(
          A.tenantId,
          { accountId: boxA1.id, openingAmount: '20' },
          { key: key(), user: recep1 },
        );
        await expectCode(
          service.close(
            A.tenantId,
            s.id,
            { countedAmount: '20' },
            { key: key(), user: recep2 },
          ),
          ErrorCode.CASH_SHIFT_NOT_OWNER,
        );
        const closed = await service.close(
          A.tenantId,
          s.id,
          { countedAmount: '20' },
          { key: key(), user: owner },
        );
        expect(closed.closedOnBehalf).toBe(true);
        expect(closed.closedByUserId).toBe(owner.id);
        const detail = await service.detail(A.tenantId, owner, s.id);
        expect(detail.history[1].actorUserId).toBe(owner.id);
      },
    );

    guard(
      'a receptionist sees only their own shifts; the owner sees all; a colleague’s shift is a 404',
      async () => {
        const mine = await service.open(
          A.tenantId,
          { accountId: boxA1.id, openingAmount: '1' },
          { key: key(), user: recep1 },
        );
        const theirs = await service.open(
          A.tenantId,
          { accountId: boxA2.id, openingAmount: '2' },
          { key: key(), user: recepBranch2 },
        );
        const r1 = await service.list(A.tenantId, recep1, {
          page: 1,
          limit: 100,
        });
        expect(r1.data.every((s) => s.openedByUserId === recep1.id)).toBe(
          true,
        );
        // asking for someone else's shifts is ignored for an operator
        const r1b = await service.list(A.tenantId, recep1, {
          page: 1,
          limit: 100,
          openedByUserId: recepBranch2.id,
        });
        expect(r1b.data.some((s) => s.id === theirs.id)).toBe(false);
        await expectCode(
          service.detail(A.tenantId, recep1, theirs.id),
          ErrorCode.NOT_FOUND,
        );
        const all = await service.list(A.tenantId, owner, {
          page: 1,
          limit: 100,
          status: 'OPEN',
        });
        expect(all.data.map((s) => s.id).sort()).toEqual(
          [mine.id, theirs.id].sort(),
        );
        // open shifts report a live duration
        expect(all.data[0].durationMinutes).toBeGreaterThanOrEqual(0);
      },
    );

    guard(
      'a branch manager sees only their branch’s shifts and cannot close another staff member’s',
      async () => {
        const b1 = await service.open(
          A.tenantId,
          { accountId: boxA1.id, openingAmount: '1' },
          { key: key(), user: recep1 },
        );
        const b2 = await service.open(
          A.tenantId,
          { accountId: boxA2.id, openingAmount: '2' },
          { key: key(), user: recepBranch2 },
        );
        const seen = await service.list(A.tenantId, branchManager2, {
          page: 1,
          limit: 100,
          status: 'OPEN',
        });
        expect(seen.data.map((s) => s.id)).toEqual([b2.id]);
        await expectCode(
          service.detail(A.tenantId, branchManager2, b1.id),
          ErrorCode.NOT_FOUND,
        );
        await expectCode(
          service.list(A.tenantId, branchManager2, {
            page: 1,
            limit: 10,
            branchId: A.branch1,
          }),
          ErrorCode.PERMISSION_DENIED,
        );
        await expectCode(
          service.close(
            A.tenantId,
            b2.id,
            { countedAmount: '2' },
            { key: key(), user: branchManager2 },
          ),
          ErrorCode.CASH_SHIFT_NOT_OWNER,
        );
      },
    );

    guard(
      'a receptionist cannot open a shift on another branch’s cash box (404)',
      async () => {
        await expectCode(
          service.open(
            A.tenantId,
            { accountId: boxA2.id, openingAmount: '0' },
            { key: key(), user: recep1 },
          ),
          ErrorCode.NOT_FOUND,
        );
      },
    );

    guard('another clinic’s cash box and shifts are invisible (404)', async () => {
      const bShift = await service.open(
        B.tenantId,
        { accountId: boxB1.id, openingAmount: '5' },
        { key: key(), user: ownerB },
      );
      // clinic A's owner, using clinic B's ids inside clinic A's tenant context
      await expectCode(
        service.open(
          A.tenantId,
          { accountId: boxB1.id, openingAmount: '0' },
          { key: key(), user: owner },
        ),
        ErrorCode.NOT_FOUND,
      );
      await expectCode(
        service.detail(A.tenantId, owner, bShift.id),
        ErrorCode.NOT_FOUND,
      );
      await expectCode(
        service.close(
          A.tenantId,
          bShift.id,
          { countedAmount: '5' },
          { key: key(), user: owner },
        ),
        ErrorCode.NOT_FOUND,
      );
      const aList = await service.list(A.tenantId, owner, {
        page: 1,
        limit: 100,
      });
      expect(aList.data.some((s) => s.id === bShift.id)).toBe(false);
      // cash in clinic B never reaches clinic A
      await move(boxB1, { direction: 'IN', amountCents: 12_300 });
      const bDetail = await service.detail(B.tenantId, ownerB, bShift.id);
      expect(bDetail.expectedAmount).toBe(128);
    });
  });

  describe('a payment racing the close', () => {
    guard(
      'is either inside the shift (and its expected amount) or after it — never lost, never in a closed shift',
      async () => {
        const s = await service.open(
          A.tenantId,
          { accountId: boxA1.id, openingAmount: '0' },
          { key: key(), user: recep1 },
        );
        const [payment, closed] = await Promise.all([
          move(boxA1, { direction: 'IN', amountCents: 4_000 }),
          service.close(
            A.tenantId,
            s.id,
            { countedAmount: '40', note: 'race test' },
            { key: key(), user: recep1 },
          ),
        ]);
        const [row] = await ds.query(
          `SELECT "shiftId" FROM treasury_movements WHERE id = $1`,
          [payment!.id],
        );
        if (row.shiftId === s.id) {
          expect(closed.expectedAmount).toBe(40);
          expect(closed.difference).toBe(0);
        } else {
          expect(row.shiftId).toBeNull();
          expect(closed.expectedAmount).toBe(0);
          expect(closed.difference).toBe(40);
        }
      },
    );
  });
});
