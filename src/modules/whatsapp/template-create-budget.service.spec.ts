import { AppError } from '../../common/errors';
import {
  CREATE_BUDGET_EXHAUSTED,
  createBudgetRetryAt,
  WhatsappTemplateCreateBudgetService,
} from './template-create-budget.service';

describe('WhatsappTemplateCreateBudgetService (one per-WABA creation ledger)', () => {
  let settings: Record<string, unknown>;
  let window: { used: number; oldest: Date | null };
  let tx: { query: jest.Mock };
  let ds: { query: jest.Mock; transaction: jest.Mock };
  let service: WhatsappTemplateCreateBudgetService;

  const countRow = () => [{ used: String(window.used), oldest: window.oldest }];

  beforeEach(() => {
    settings = {};
    window = { used: 0, oldest: null };
    tx = {
      query: jest.fn(async (sql: string) =>
        /SELECT count/.test(sql) ? countRow() : [],
      ),
    };
    ds = {
      query: jest.fn(async () => countRow()),
      transaction: jest.fn(async (fn: (m: unknown) => unknown) => fn(tx)),
    };
    service = new WhatsappTemplateCreateBudgetService(
      ds as never,
      { get: (k: string, d: unknown) => settings[k] ?? d } as never,
    );
  });

  describe('limit', () => {
    it.each([
      [undefined, 60],
      [10, 10],
      [100, 100],
      [5000, 100], // never above Meta's own cap
      [0, 60],
      ['abc', 60],
    ])('WHATSAPP_TEMPLATE_CREATES_PER_HOUR=%p → %p', (raw, expected) => {
      if (raw !== undefined) settings.WHATSAPP_TEMPLATE_CREATES_PER_HOUR = raw;
      expect(service.limit()).toBe(expected);
    });
  });

  describe('reserve', () => {
    it('under the limit: locks the WABA, records the call BEFORE Meta is called, prunes old rows', async () => {
      window.used = 59;
      await expect(
        service.reserve('t1', 'waba-1', 'single', 'tpl-1'),
      ).resolves.toBeUndefined();

      const sqls = tx.query.mock.calls.map((c) => String(c[0]));
      expect(sqls[0]).toContain('pg_advisory_xact_lock');
      expect(tx.query.mock.calls[0][1]).toEqual(['wa-tpl-create:waba-1']);
      expect(sqls[1]).toMatch(/count\(\*\)[\s\S]*"waba_id" = \$1/);
      expect(sqls[2]).toContain('INSERT INTO "whatsapp_template_create_calls"');
      expect(tx.query.mock.calls[2][1]).toEqual([
        't1',
        'waba-1',
        'single',
        'tpl-1',
      ]);
      expect(sqls[3]).toContain('DELETE FROM "whatsapp_template_create_calls"');
    });

    it('at the limit: refuses with 429 WABA_CREATE_BUDGET_EXHAUSTED and records nothing', async () => {
      const oldest = new Date(Date.now() - 20 * 60_000);
      window.used = 60;
      window.oldest = oldest;
      const err = await service
        .reserve('t1', 'waba-1', 'bulk')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).statusCode).toBe(429);
      expect((err as AppError).publicContext).toMatchObject({
        reason: CREATE_BUDGET_EXHAUSTED,
        limitPerHour: 60,
      });
      // Frees when the oldest call of the window leaves it (+5 s slack).
      expect(createBudgetRetryAt(err)!.getTime()).toBe(
        oldest.getTime() + 60 * 60_000 + 5_000,
      );
      expect(tx.query.mock.calls.some((c) => /INSERT/.test(String(c[0])))).toBe(
        false,
      );
    });

    it('counts every source together: the budget is the WABA’s, not the path’s', async () => {
      settings.WHATSAPP_TEMPLATE_CREATES_PER_HOUR = 2;
      window.used = 2;
      window.oldest = new Date();
      await expect(service.reserve('t1', 'waba-1', 'single')).rejects.toThrow(
        AppError,
      );
      const countSql = String(tx.query.mock.calls[1][0]);
      expect(countSql).not.toContain('source');
    });
  });

  describe('freeAt', () => {
    it('null while there is room; otherwise when the oldest call leaves the window', async () => {
      window.used = 3;
      await expect(service.freeAt('waba-1')).resolves.toBeNull();
      const oldest = new Date(Date.now() - 59 * 60_000);
      window.used = 60;
      window.oldest = oldest;
      await expect(service.freeAt('waba-1')).resolves.toEqual(
        new Date(oldest.getTime() + 60 * 60_000 + 5_000),
      );
    });
  });

  describe('createBudgetRetryAt', () => {
    it('reads only budget refusals', () => {
      expect(createBudgetRetryAt(new Error('x'))).toBeNull();
      expect(
        createBudgetRetryAt({ publicContext: { reason: 'OTHER' } }),
      ).toBeNull();
      const at = '2030-01-01T00:00:00.000Z';
      expect(
        createBudgetRetryAt({
          publicContext: { reason: CREATE_BUDGET_EXHAUSTED, retryAt: at },
        }),
      ).toEqual(new Date(at));
    });
  });
});
