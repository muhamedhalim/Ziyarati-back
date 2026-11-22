/**
 * Spec 018, US6 (tasks T117–T121) — profit and cash-flow endpoints and the five finance
 * exports over HTTP against real PostgreSQL (the real `AppModule`, guards, RBAC):
 * US6 AC1 (an export's total equals the screen's, a Branch manager's file holds only their own
 * branch), AC2 (no bare "Revenue" header), per-entry permissions on top of `reports.export`,
 * OD-13 (compensation columns), tenant isolation.
 */
import request from 'supertest';
import superagent from 'superagent';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { createLimitedActor } from './utils/limited-actor';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { PERMISSION } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);
const YESTERDAY = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const RANGE = `from=${YESTERDAY}&to=${TODAY}`;

const asBinary = <T extends request.Test>(req: T): T =>
  req.buffer(true).parse(superagent.parse['application/octet-stream']) as T;

type Sheet = { columns: string[]; rows: Record<string, unknown>[] };

/** Every worksheet of an XLSX as `{ columns, rows }` keyed by sheet name. */
async function readWorkbook(buffer: Buffer): Promise<Record<string, Sheet>> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  const out: Record<string, Sheet> = {};
  wb.eachSheet((ws) => {
    const header = (ws.getRow(1).values as unknown[]).slice(1).map(String);
    const rows: Record<string, unknown>[] = [];
    ws.eachRow((row, n) => {
      if (n === 1) return;
      const vals = (row.values as unknown[]).slice(1);
      rows.push(Object.fromEntries(header.map((h, i) => [h, vals[i] ?? ''])));
    });
    out[ws.name] = { columns: header, rows };
  });
  return out;
}

describe('Finance profit, cash flow and exports — HTTP e2e (spec 018 T117–T121)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchA: string;
  let branchB: string;
  let categoryId: string;
  let bankId: string;
  let cashBoxA: string;
  let exporterNoFinance: { userId: string; token: string };
  let analyst: { userId: string; token: string };
  let branchAnalyst: { userId: string; token: string };
  let branchExporter: { userId: string; token: string };
  let invoicesExporter: { userId: string; token: string };

  const http = () => request(e2e.app.getHttpServer());
  const post = (tok: string, url: string, body: object = {}, key?: string) => {
    const r = http()
      .post(`${API}${url}`)
      .set(...authHeader(tok));
    if (key) r.set('Idempotency-Key', key);
    return r.send(body);
  };
  const get = (tok: string, url: string) =>
    http()
      .get(`${API}${url}`)
      .set(...authHeader(tok));
  const exportOf = (tok: string, report: string, filters: object = {}) =>
    asBinary(
      http()
        .post(`${API}/reports/export`)
        .set(...authHeader(tok)),
    ).send({ report, filters });
  const k = () => `k-${randomUUID()}`;

  const addBranch = (tenantId: string, name: string) =>
    e2e.dataSource
      .getRepository(Branch)
      .save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: tenantId } as Tenant,
          name,
          timezone: 'UTC',
          is_active: true,
        }),
      )
      .then((b) => b.id);

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'fx-owner');
    foreign = await createOwnerFixture(e2e, 'fx-foreign');
    branchA = await addBranch(owner.tenantId, 'Export Branch A');
    branchB = await addBranch(owner.tenantId, 'Export Branch B');

    await get(owner.token, '/finance/settings').expect(200);
    categoryId = (await get(owner.token, '/expenses/categories').expect(200))
      .body.data[0].id;

    // Treasury: ensure the cash boxes, add a bank with an opening balance, move 100 cash → bank.
    const accounts = (await get(owner.token, '/treasury/accounts').expect(200))
      .body.data as any[];
    cashBoxA = accounts.find(
      (a) => a.kind === 'CASH_BOX' && a.branchId === branchA,
    ).id;
    bankId = (
      await post(owner.token, '/treasury/accounts', { name: 'Export bank' }).expect(201)
    ).body.id;
    await post(
      owner.token,
      '/treasury/opening-balances',
      { accountId: bankId, amount: '2500.00' },
      k(),
    ).expect(200);

    // Expenses: 1000 paid in cash from branch A's box, 400 unpaid in branch B.
    await post(
      owner.token,
      '/expenses',
      {
        categoryId,
        amount: '1000.00',
        incurredOn: TODAY,
        payee: 'Landlord A',
        branchId: branchA,
        payNow: { method: 'cash', paidOn: TODAY },
      },
      k(),
    ).expect(200);
    await post(
      owner.token,
      '/expenses',
      {
        categoryId,
        amount: '400.00',
        incurredOn: TODAY,
        payee: 'Supplier B',
        branchId: branchB,
      },
      k(),
    ).expect(200);
    await post(
      owner.token,
      '/treasury/transfers',
      {
        fromAccountId: cashBoxA,
        toAccountId: bankId,
        amount: '100.00',
        occurredOn: TODAY,
      },
      k(),
    ).expect(200);

    exporterNoFinance = await createLimitedActor(
      e2e,
      owner.tenantId,
      [PERMISSION.REPORTS_EXPORT],
      'fx-noperm',
    );
    analyst = await createLimitedActor(
      e2e,
      owner.tenantId,
      [PERMISSION.REPORTS_EXPORT, PERMISSION.FINANCE_ANALYTICS_READ],
      'fx-analyst',
    );
    branchAnalyst = await createLimitedActor(
      e2e,
      owner.tenantId,
      [PERMISSION.FINANCE_ANALYTICS_READ, PERMISSION.BRANCHES_UPDATE_OWN],
      'fx-branch-analyst',
    );
    branchExporter = await createLimitedActor(
      e2e,
      owner.tenantId,
      [
        PERMISSION.REPORTS_EXPORT,
        PERMISSION.EXPENSES_READ,
        PERMISSION.BRANCHES_UPDATE_OWN,
      ],
      'fx-branch-exporter',
    );
    invoicesExporter = await createLimitedActor(
      e2e,
      owner.tenantId,
      [PERMISSION.REPORTS_EXPORT, PERMISSION.INVOICES_READ],
      'fx-invoices',
    );
    for (const actor of [branchAnalyst, branchExporter]) {
      await e2e.dataSource.getRepository(BranchUser).save({
        tenant: { id: owner.tenantId } as Tenant,
        branch: { id: branchA } as Branch,
        user: { id: actor.userId } as User,
      });
    }
  }, 120_000);

  afterAll(async () => {
    await e2e?.app?.close();
  });

  describe('GET /analytics/finance/profit (T117)', () => {
    it('shows the five steps and ties to the summary tile: expenses 1400 by category, same operating profit', async () => {
      const profit = (await get(owner.token, `/analytics/finance/profit?${RANGE}`).expect(200)).body;
      const summary = (await get(owner.token, `/analytics/finance/summary?${RANGE}`).expect(200)).body;

      expect(profit.steps.map((s: any) => s.key)).toEqual([
        'netSales',
        'salesRefunds',
        'operatingExpenses',
        'doctorCompensation',
        'operatingProfit',
      ]);
      const expenses = profit.steps.find((s: any) => s.key === 'operatingExpenses');
      expect(expenses.amount).toBe(1400);
      expect(expenses.byCategory.reduce((a: number, c: any) => a + c.amount, 0)).toBe(1400);
      expect(expenses.amount).toBe(summary.metrics.operatingExpenses);
      expect(profit.steps.find((s: any) => s.key === 'operatingProfit').amount).toBe(
        summary.metrics.operatingProfit,
      );
      expect(profit.steps.find((s: any) => s.key === 'netSales').amount).toBe(
        summary.metrics.netSales,
      );
      expect(profit.steps.find((s: any) => s.key === 'salesRefunds').amount).toBe(
        summary.metrics.refunds.sales,
      );
      expect(typeof profit.computedAt).toBe('string');
    });

    it('a branch-restricted caller sees only their own branch’s expenses (1000), never branch B’s 400', async () => {
      const profit = (
        await get(branchAnalyst.token, `/analytics/finance/profit?${RANGE}`).expect(200)
      ).body;
      expect(profit.scope.branchId).toBe('MINE');
      expect(profit.steps.find((s: any) => s.key === 'operatingExpenses').amount).toBe(1000);
      await get(
        branchAnalyst.token,
        `/analytics/finance/profit?${RANGE}&branchId=${branchB}`,
      ).expect(403);
    });

    it('needs finance.analytics.read (403 otherwise) and a clinic never sees another clinic’s figures', async () => {
      await get(exporterNoFinance.token, `/analytics/finance/profit?${RANGE}`).expect(403);
      const theirs = (await get(foreign.token, `/analytics/finance/profit?${RANGE}`).expect(200)).body;
      expect(theirs.steps.find((s: any) => s.key === 'operatingExpenses').amount).toBe(0);
      await get(
        foreign.token,
        `/analytics/finance/profit?${RANGE}&branchId=${branchA}`,
      ).expect(404);
    });

    it('rejects a missing or backwards range and an unknown field (400)', async () => {
      await get(owner.token, `/analytics/finance/profit`).expect(400);
      await get(owner.token, `/analytics/finance/profit?from=${TODAY}&to=${YESTERDAY}`).expect(400);
      await get(owner.token, `/analytics/finance/profit?${RANGE}&tenantId=${foreign.tenantId}`).expect(400);
    });

  });

  describe('GET /analytics/finance/cash-flow (T117)', () => {
    it('lists the transfer on its own line, excludes it from net, and ties to the summary tile and account balances', async () => {
      const flow = (await get(owner.token, `/analytics/finance/cash-flow?${RANGE}`).expect(200)).body;
      const summary = (await get(owner.token, `/analytics/finance/summary?${RANGE}`).expect(200)).body;

      expect(flow.tracked).toBe(true);
      const transfer = flow.byCategory.find((c: any) => c.category === 'TRANSFER');
      expect(transfer).toMatchObject({ in: 100, out: 100, excludedFromNet: true });
      const net = flow.byCategory
        .filter((c: any) => !c.excludedFromNet)
        .reduce((a: number, c: any) => a + c.in - c.out, 0);
      expect(Math.round(net * 100) / 100).toBe(flow.netCashFlow);
      expect(flow.netCashFlow).toBe(summary.metrics.netCashFlow);

      // Per account: closing = opening + in − out = the balance the Treasury tab reports.
      const accounts = (await get(owner.token, '/treasury/accounts').expect(200)).body.data as any[];
      for (const row of flow.byAccount) {
        expect(Math.round((row.opening + row.in - row.out) * 100) / 100).toBe(row.closing);
        const acc = accounts.find((a) => a.id === row.accountId);
        expect(row.closing).toBe(acc.balance);
      }
      const bank = flow.byAccount.find((a: any) => a.accountId === bankId);
      expect(bank).toMatchObject({ kind: 'BANK', in: 2600, out: 0, closing: 2600 });
    });

    it('a branch-restricted caller’s cash flow covers only their branch’s movements', async () => {
      const flow = (
        await get(branchAnalyst.token, `/analytics/finance/cash-flow?${RANGE}`).expect(200)
      ).body;
      const ids = flow.byAccount.map((a: any) => a.accountId);
      expect(ids).not.toContain(bankId);
      // Branch B's cash box (no movements) and every clinic-wide account stay out of a branch caller's view.
      for (const row of flow.byAccount) expect(row.kind).toBe('CASH_BOX');
    });

    it('needs finance.analytics.read', async () => {
      await get(exporterNoFinance.token, `/analytics/finance/cash-flow?${RANGE}`).expect(403);
    });

    it('is "not tracked" (null net, no rows) before treasury go-live — never a zero', async () => {
      await e2e.dataSource.query(
        `UPDATE tenant_finance_settings SET treasury_tracking_started_at = now() + interval '30 days' WHERE "tenantId" = $1`,
        [foreign.tenantId],
      );
      const flow = (await get(foreign.token, `/analytics/finance/cash-flow?${RANGE}`).expect(200)).body;
      expect(flow).toMatchObject({ tracked: false, netCashFlow: null, byCategory: [], byAccount: [] });
    });
  });

  describe('POST /reports/export — finance keys (T118)', () => {
    it('lists a finance export only to a caller holding its own permission', async () => {
      const none = (await get(exporterNoFinance.token, '/reports/export/reports').expect(200)).body;
      expect(none.map((r: any) => r.key)).not.toContain('finance-summary');
      const mine = (await get(analyst.token, '/reports/export/reports').expect(200)).body;
      const keys = mine.map((r: any) => r.key);
      expect(keys).toContain('finance-summary');
      expect(keys).not.toContain('expense-register');
      const all = (await get(owner.token, '/reports/export/reports').expect(200)).body.map(
        (r: any) => r.key,
      );
      for (const key of [
        'finance-summary',
        'expense-register',
        'compensation-statement',
        'treasury-movements',
        'receivables-aging',
      ]) {
        expect(all).toContain(key);
      }
    });

    it('reports.export alone exports no finance data: 403 for each key', async () => {
      for (const report of [
        'finance-summary',
        'expense-register',
        'treasury-movements',
        'receivables-aging',
      ]) {
        const res = await exportOf(exporterNoFinance.token, report, {
          from: YESTERDAY,
          to: TODAY,
          accountId: bankId,
        });
        expect(res.status).toBe(403);
      }
      await exportOf(analyst.token, 'expense-register', { from: YESTERDAY, to: TODAY }).then(
        (r) => expect(r.status).toBe(403),
      );
    });

    it('finance-summary: the file’s tiles equal the screen’s, headers name the measure, no bare "Revenue"', async () => {
      const res = await exportOf(owner.token, 'finance-summary', { from: YESTERDAY, to: TODAY });
      expect(res.status).toBe(200);
      const wb = await readWorkbook(res.body as Buffer);
      const summary = (await get(owner.token, `/analytics/finance/summary?${RANGE}`).expect(200)).body;

      const value = (m: string) =>
        wb.Summary.rows.find((r) => r.Measure === m)?.['This period'];
      expect(value('Net sales')).toBe(summary.metrics.netSales);
      expect(value('Operating expenses')).toBe(1400);
      expect(value('Operating profit')).toBe(summary.metrics.operatingProfit);
      expect(value('Collected revenue (net of refunds)')).toBe(summary.metrics.collectedRevenue);
      for (const sheet of Object.values(wb)) {
        for (const c of sheet.columns) expect(c.trim().toLowerCase()).not.toBe('revenue');
      }
      // Branch sheet totals equal the summary too.
      const branches = wb['By branch'].rows;
      const total = branches.find((r) => r.Branch === 'Total')!;
      expect(total['Net sales']).toBe(summary.metrics.netSales);
    });

    it('OD-13: an analyst without compensation.read gets no per-doctor compensation column', async () => {
      const res = await exportOf(analyst.token, 'finance-summary', { from: YESTERDAY, to: TODAY });
      expect(res.status).toBe(200);
      const wb = await readWorkbook(res.body as Buffer);
      expect(wb['By doctor'].columns).not.toContain('Doctor compensation');
      // The scope total is still part of the summary.
      expect(wb.Summary.rows.some((r) => r.Measure === 'Doctor compensation')).toBe(true);

      const full = await exportOf(owner.token, 'finance-summary', { from: YESTERDAY, to: TODAY });
      const fullWb = await readWorkbook(full.body as Buffer);
      expect(fullWb['By doctor'].columns).toContain('Doctor compensation');
    });

    it('expense-register: every row of the screen, total equals the screen’s; a Branch manager’s file holds only their branch', async () => {
      const res = await exportOf(owner.token, 'expense-register', { from: YESTERDAY, to: TODAY });
      expect(res.status).toBe(200);
      const wb = await readWorkbook(res.body as Buffer);
      const screen = (await get(owner.token, `/expenses?from=${YESTERDAY}&to=${TODAY}&limit=100`).expect(200)).body;
      expect(wb.Expenses.rows).toHaveLength(screen.total);
      const sum = (rows: Record<string, unknown>[], col: string) =>
        rows.reduce((a, r) => a + Number(r[col]), 0);
      expect(sum(wb.Expenses.rows, 'Expense amount')).toBe(
        screen.data.reduce((a: number, e: any) => a + e.amount, 0),
      );
      expect(sum(wb.Expenses.rows, 'Expense amount')).toBe(1400);

      const mine = await exportOf(branchExporter.token, 'expense-register', { from: YESTERDAY, to: TODAY });
      expect(mine.status).toBe(200);
      const mineWb = await readWorkbook(mine.body as Buffer);
      expect(mineWb.Expenses.rows).toHaveLength(1);
      expect(mineWb.Expenses.rows[0].Payee).toBe('Landlord A');
      expect(mineWb.Expenses.rows.some((r) => r.Payee === 'Supplier B')).toBe(false);
    });

    it('treasury-movements: the bank account’s movements equal the screen’s', async () => {
      const res = await exportOf(owner.token, 'treasury-movements', {
        accountId: bankId,
        from: YESTERDAY,
        to: TODAY,
      });
      expect(res.status).toBe(200);
      const wb = await readWorkbook(res.body as Buffer);
      const screen = (
        await get(owner.token, `/treasury/accounts/${bankId}/movements?from=${YESTERDAY}&to=${TODAY}&limit=100`).expect(200)
      ).body;
      expect(wb.Movements.rows).toHaveLength(screen.total);
      expect(wb.Movements.rows.reduce((a, r) => a + Number(r['Movement amount']), 0)).toBe(
        screen.data.reduce((a: number, m: any) => a + m.amount, 0),
      );
      // The account id is required and must belong to the caller's clinic.
      const missing = await exportOf(owner.token, 'treasury-movements', { from: YESTERDAY, to: TODAY });
      expect(missing.status).toBe(400);
      const cross = await exportOf(foreign.token, 'treasury-movements', {
        accountId: bankId,
        from: YESTERDAY,
        to: TODAY,
      });
      expect(cross.status).toBe(404);
    });

    it('receivables-aging: the file equals the Financial tab’s receivables for an invoices.read holder', async () => {
      const res = await exportOf(invoicesExporter.token, 'receivables-aging', { asOf: TODAY });
      expect(res.status).toBe(200);
      const wb = await readWorkbook(res.body as Buffer);
      const rows = wb['Receivables aging'].rows;
      const total = rows.find((r) => r['Age (days since issue)'] === 'Total receivables')!;
      const screen = (await get(owner.token, `/analytics/finance/receivables?asOf=${TODAY}`).expect(200)).body;
      expect(total['Balance due']).toBe(screen.total);
      expect(rows.filter((r) => String(r['Age (days since issue)']).match(/^\d/))).toHaveLength(4);
    });

    it('compensation-statement needs compensation.read, and refuses an unknown or foreign doctor', async () => {
      const denied = await exportOf(analyst.token, 'compensation-statement', {
        staffId: randomUUID(),
      });
      expect(denied.status).toBe(403);
      const missing = await exportOf(owner.token, 'compensation-statement', {
        staffId: randomUUID(),
      });
      expect(missing.status).toBe(404);
    });

    it('rejects an unknown key and a PDF request (400)', async () => {
      expect((await exportOf(owner.token, 'finance-everything')).status).toBe(400);
      const pdf = await asBinary(
        http()
          .post(`${API}/reports/export`)
          .set(...authHeader(owner.token)),
      ).send({ report: 'finance-summary', format: 'PDF', filters: { from: YESTERDAY, to: TODAY } });
      expect(pdf.status).toBe(400);
    });
  });
});
