import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { assertSupportedCurrency } from '../finance-periods/finance-currency';
import { readFinanceSettings } from '../finance-periods/finance-settings';
import type { TreasuryAccountKind } from '../../entities/Finance/TreasuryAccount';

/**
 * Treasury accounts as plain functions over the caller's `EntityManager` (spec
 * 018, internal-hooks §1, task T051). The `ensure*` functions are called by
 * `recordTreasuryMovement`'s callers (counter payments, refunds, payouts, the
 * online-capture consumer) and create the system accounts lazily:
 *
 *  - one CASH_BOX per (branch, currency),
 *  - one GATEWAY_CLEARING per currency,
 *  - one system default BANK ("Main bank account") per currency, used when a
 *    card / bank-transfer payment names no account and none is configured.
 *
 * Each is "SELECT, else INSERT … ON CONFLICT DO NOTHING, SELECT": a partial
 * unique index makes the create race-safe, so ten concurrent callers end up with
 * ONE account (worst case three statements, usually one).
 */
export interface TreasuryAccountRef {
  id: string;
  tenantId: string;
  kind: TreasuryAccountKind;
  branchId: string | null;
  currency: string;
  name: string;
  isSystem: boolean;
  archivedAt: Date | null;
  /** The branch timezone — present for cash boxes only. */
  timezone: string | null;
}

type AccountRow = {
  id: string;
  tenantId: string;
  kind: TreasuryAccountKind;
  branchId: string | null;
  currency: string;
  name: string;
  is_system: boolean;
  archived_at: Date | null;
  timezone: string | null;
};

const SELECT = `SELECT a."id", a."tenantId", a."kind", a."branchId", a."currency", a."name",
       a."is_system", a."archived_at", b."timezone"
  FROM "treasury_accounts" a
  LEFT JOIN "branches" b ON b."id" = a."branchId"`;

const toRef = (r: AccountRow): TreasuryAccountRef => ({
  id: r.id,
  tenantId: r.tenantId,
  kind: r.kind,
  branchId: r.branchId,
  currency: r.currency.trim(),
  name: r.name,
  isSystem: r.is_system,
  archivedAt: r.archived_at,
  timezone: r.kind === 'CASH_BOX' ? r.timezone : null,
});

/** The cash box of a branch and currency (created on first use). */
export async function ensureCashBox(
  m: EntityManager,
  tenantId: string,
  branchId: string,
  currency: string,
): Promise<TreasuryAccountRef> {
  const cur = assertSupportedCurrency(currency);
  const find = async (): Promise<TreasuryAccountRef | null> => {
    const rows = (await m.query(
      `${SELECT} WHERE a."tenantId" = $1 AND a."kind" = 'CASH_BOX' AND a."branchId" = $2 AND a."currency" = $3`,
      [tenantId, branchId, cur],
    )) as AccountRow[];
    return rows[0] ? toRef(rows[0]) : null;
  };
  const found = await find();
  if (found) return found;
  await m.query(
    `INSERT INTO "treasury_accounts" ("tenantId", "kind", "branchId", "currency", "name", "is_system")
     SELECT $1, 'CASH_BOX', b."id", $3, 'Cash box - ' || b."name", true
       FROM "branches" b WHERE b."id" = $2 AND b."tenantId" = $1
     ON CONFLICT ("tenantId", "branchId", "currency") WHERE "kind" = 'CASH_BOX' DO NOTHING`,
    [tenantId, branchId, cur],
  );
  const created = await find();
  if (!created) {
    // The branch is not this clinic's: never create an account for it.
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Branch not found' });
  }
  return created;
}

/** The gateway-clearing account of a currency (created on first use). */
export async function ensureClearing(
  m: EntityManager,
  tenantId: string,
  currency: string,
): Promise<TreasuryAccountRef> {
  const cur = assertSupportedCurrency(currency);
  const find = async (): Promise<TreasuryAccountRef | null> => {
    const rows = (await m.query(
      `${SELECT} WHERE a."tenantId" = $1 AND a."kind" = 'GATEWAY_CLEARING' AND a."currency" = $2`,
      [tenantId, cur],
    )) as AccountRow[];
    return rows[0] ? toRef(rows[0]) : null;
  };
  const found = await find();
  if (found) return found;
  await m.query(
    `INSERT INTO "treasury_accounts" ("tenantId", "kind", "currency", "name", "is_system")
     VALUES ($1, 'GATEWAY_CLEARING', $2, 'Gateway clearing', true)
     ON CONFLICT ("tenantId", "currency") WHERE "kind" = 'GATEWAY_CLEARING' DO NOTHING`,
    [tenantId, cur],
  );
  return (await find()) as TreasuryAccountRef;
}

/**
 * The bank account a card / bank-transfer payment lands in when the caller names
 * none: the configured default (same currency, not archived), else the system
 * "Main bank account" of the currency, created on first use and then recorded as
 * the default when none was set.
 */
export async function ensureDefaultBank(
  m: EntityManager,
  tenantId: string,
  currency: string,
): Promise<TreasuryAccountRef> {
  const cur = assertSupportedCurrency(currency);
  const settings = await readFinanceSettings(m, tenantId);
  if (settings.defaultBankAccountId) {
    const rows = (await m.query(
      `${SELECT} WHERE a."tenantId" = $1 AND a."id" = $2 AND a."kind" = 'BANK'
         AND a."currency" = $3 AND a."archived_at" IS NULL`,
      [tenantId, settings.defaultBankAccountId, cur],
    )) as AccountRow[];
    if (rows[0]) return toRef(rows[0]);
  }
  const find = async (): Promise<TreasuryAccountRef | null> => {
    const rows = (await m.query(
      `${SELECT} WHERE a."tenantId" = $1 AND a."kind" = 'BANK' AND a."is_system" = true
         AND a."currency" = $2`,
      [tenantId, cur],
    )) as AccountRow[];
    return rows[0] ? toRef(rows[0]) : null;
  };
  let account = await find();
  if (!account) {
    await m.query(
      `INSERT INTO "treasury_accounts" ("tenantId", "kind", "currency", "name", "is_system")
       VALUES ($1, 'BANK', $2, 'Main bank account', true)
       ON CONFLICT ("tenantId", "currency") WHERE "kind" = 'BANK' AND "is_system" = true DO NOTHING`,
      [tenantId, cur],
    );
    account = (await find()) as TreasuryAccountRef;
  }
  if (!settings.defaultBankAccountId) {
    await m.query(
      `UPDATE "tenant_finance_settings" SET "default_bank_account_id" = $2, "updated_at" = now()
        WHERE "tenantId" = $1 AND "default_bank_account_id" IS NULL`,
      [tenantId, account.id],
    );
  }
  return account;
}

/**
 * Loads an account of the tenant (404 when it is not theirs). `lock` takes a row
 * lock: `update` for operations that must serialise (transfers, adjustments,
 * archive), `share` for the many writers that only need to know the account is
 * not being closed under them.
 */
export async function loadAccount(
  m: EntityManager,
  tenantId: string,
  accountId: string,
  lock?: 'update' | 'share',
): Promise<TreasuryAccountRef> {
  const suffix =
    lock === 'update'
      ? ' FOR UPDATE OF a'
      : lock === 'share'
        ? ' FOR SHARE OF a'
        : '';
  const rows = (await m.query(
    `${SELECT} WHERE a."tenantId" = $1 AND a."id" = $2${suffix}`,
    [tenantId, accountId],
  )) as AccountRow[];
  if (!rows[0]) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Account not found' });
  }
  return toRef(rows[0]);
}

/** Locks several accounts in id order (deadlock-free for any two transfers) and returns them by id. */
export async function lockAccountsInOrder(
  m: EntityManager,
  tenantId: string,
  accountIds: string[],
): Promise<Map<string, TreasuryAccountRef>> {
  const ids = [...new Set(accountIds)].sort();
  const out = new Map<string, TreasuryAccountRef>();
  for (const id of ids)
    out.set(id, await loadAccount(m, tenantId, id, 'update'));
  return out;
}
