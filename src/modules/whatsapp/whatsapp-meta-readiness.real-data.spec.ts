/**
 * Production-readiness review of the WhatsApp-templates work (2026-12-13),
 * proved against REAL Postgres rather than mocks:
 *
 *  1. the 24 h customer-service window (`WhatsappServiceWindowService`) —
 *     boundaries, session time zones, late-delivered messages, missing data;
 *  2. webhook ordering per event KIND — a late event of one kind is not
 *     dropped because a newer event of another kind arrived first (templates
 *     and accounts), while a late event of the SAME kind still is;
 *  3. the per-WABA template-creation budget — concurrent callers can never
 *     take more slots than the limit.
 *
 * Synthetic data only, tagged with a random suffix, and removed afterwards.
 * Needs a migrated Postgres reachable through `SeedDataSource` (`DATABASE_URL`).
 */
import { randomUUID } from 'node:crypto';
import type { DataSource, QueryRunner } from 'typeorm';

import { WhatsappAccount } from '../../entities/WhatsApp/WhatsappAccount';
import { WhatsappTemplate } from '../../entities/WhatsApp/WhatsappTemplate';
import { SeedDataSource } from '../../seed/data-source';
import { WhatsappAccountUpdateService } from './meta/whatsapp-account-update.service';
import { WhatsappTemplateSyncService } from './meta/whatsapp-template-sync.service';
import { WhatsappTemplateCreateBudgetService } from './template-create-budget.service';
import { WhatsappServiceWindowService } from './whatsapp-service-window.service';

/** Anything that runs SQL: the DataSource or one pinned connection. */
type Queryable = { query: (sql: string, params?: unknown[]) => Promise<any> };

describe('WhatsApp templates — production readiness (real Postgres)', () => {
  let ds: DataSource;
  const tag = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];

  const tenant = async (label: string): Promise<string> => {
    const slug = `wa-ready-${label}-${tag}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active)
       VALUES ($1, $2, $3, 'APPROVED', true) RETURNING id`,
      [`WA ready ${label}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id;
  };
  const customer = async (tenantId: string): Promise<string> =>
    (
      await ds.query(
        `INSERT INTO customers ("tenantId", phone) VALUES ($1, $2) RETURNING id`,
        [tenantId, `+9665${Math.floor(Math.random() * 1e8)}`],
      )
    )[0].id;
  const account = async (tenantId: string, wabaId: string): Promise<string> =>
    (
      await ds.query(
        `INSERT INTO whatsapp_accounts ("tenantId", waba_id, phone_number_id, display_phone_number)
         VALUES ($1, $2, $3, '+966500000000') RETURNING id`,
        [tenantId, wabaId, `pn-${randomUUID().slice(0, 8)}`],
      )
    )[0].id;
  const conversation = async (
    tenantId: string,
    customerId: string,
    accountId: string,
  ): Promise<string> =>
    (
      await ds.query(
        `INSERT INTO conversations ("tenantId", "customerId", "whatsappAccountId")
         VALUES ($1, $2, $3) RETURNING id`,
        [tenantId, customerId, accountId],
      )
    )[0].id;

  beforeAll(async () => {
    ds = SeedDataSource.isInitialized
      ? SeedDataSource
      : await SeedDataSource.initialize();
  });

  afterAll(async () => {
    if (tenantIds.length) {
      await ds.query(
        `DELETE FROM whatsapp_template_create_calls WHERE "tenantId" = ANY($1)`,
        [tenantIds],
      );
      await ds.query(`DELETE FROM messages WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await ds.query(`DELETE FROM conversations WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await ds.query(
        `DELETE FROM whatsapp_templates WHERE "tenantId" = ANY($1)`,
        [tenantIds],
      );
      await ds.query(
        `DELETE FROM whatsapp_accounts WHERE "tenantId" = ANY($1)`,
        [tenantIds],
      );
      await ds.query(`DELETE FROM customers WHERE "tenantId" = ANY($1)`, [
        tenantIds,
      ]);
      await ds.query(`DELETE FROM tenants WHERE id = ANY($1)`, [tenantIds]);
    }
    if (ds?.isInitialized) await ds.destroy();
  });

  // ───────────────────────────── 1. Service window ───────────────────────────── //

  describe('24 h customer-service window', () => {
    let T: string;
    let C: string;
    let A: string;
    let A2: string;
    let conv: string;
    let windowOn: (q: Queryable) => WhatsappServiceWindowService;

    /**
     * A message whose row is written `storedAgo` before now (in the session's
     * own zone, exactly as the column default `now()` does) and, optionally,
     * whose provider send time is `sentAgo` before now.
     */
    const message = async (
      q: Queryable,
      o: {
        conv: string;
        tenant?: string;
        sender?: string;
        storedAgo?: string;
        sentAgo?: string | null;
      },
    ) => {
      await q.query(
        `INSERT INTO messages ("tenantId", "conversationId", sender_type, content, created_at, provider_sent_at)
         VALUES ($1, $2, $3, 'hi', now() - $4::interval,
                 CASE WHEN $5::text IS NULL THEN NULL ELSE now() - $5::interval END)`,
        [
          o.tenant ?? T,
          o.conv,
          o.sender ?? 'CUSTOMER',
          o.storedAgo ?? '0 seconds',
          o.sentAgo ?? null,
        ],
      );
    };

    beforeAll(async () => {
      T = await tenant('win');
      C = await customer(T);
      A = await account(T, `waba-win-${tag}`);
      A2 = await account(T, `waba-win2-${tag}`);
      windowOn = (q) =>
        new WhatsappServiceWindowService({ query: q.query.bind(q) } as never);
    });

    beforeEach(async () => {
      await ds.query(`DELETE FROM messages WHERE "tenantId" = $1`, [T]);
      await ds.query(`DELETE FROM conversations WHERE "tenantId" = $1`, [T]);
      conv = await conversation(T, C, A);
    });

    const isOpen = (customerId: string | undefined = C, accountId = A) =>
      windowOn(ds).isOpen(T, accountId, customerId);

    it.each([
      ['23 hours 59 minutes', true],
      ['24 hours -5 seconds', true],
      ['24 hours 5 seconds', false],
      ['3 days', false],
    ])(
      'a patient message stored %s ago (no provider time) → open=%s',
      async (ago, open) => {
        await message(ds, { conv, storedAgo: ago });
        await expect(isOpen()).resolves.toBe(open);
      },
    );

    it.each([
      ['1 hour', '0 seconds', true],
      ['23 hours 59 minutes', '0 seconds', true],
      // Late delivery: Meta redelivered a 25 h old message just now.
      ['25 hours', '0 seconds', false],
      ['6 days', '0 seconds', false],
    ])(
      'sent %s ago, stored %s ago → open=%s (the SEND time decides)',
      async (sentAgo, storedAgo, open) => {
        await message(ds, { conv, sentAgo, storedAgo });
        await expect(isOpen()).resolves.toBe(open);
      },
    );

    it('a provider time in the future (clock skew) never extends the window past the storage time', async () => {
      await message(ds, {
        conv,
        storedAgo: '25 hours',
        sentAgo: '-2 hours',
      });
      await expect(isOpen()).resolves.toBe(false);
    });

    it('the newest message decides: an old one plus a recent one is open', async () => {
      await message(ds, { conv, storedAgo: '3 days' });
      await message(ds, { conv, storedAgo: '2 hours', sentAgo: '2 hours' });
      await expect(isOpen()).resolves.toBe(true);
    });

    describe('missing data means CLOSED', () => {
      it('no customer id (a staff recipient)', async () => {
        await message(ds, { conv, storedAgo: '1 minute' });
        await expect(windowOn(ds).isOpen(T, A, undefined)).resolves.toBe(false);
      });

      it('no message at all', async () => {
        await expect(isOpen()).resolves.toBe(false);
      });

      it.each(['AGENT', 'BOT', 'SYSTEM'])(
        'only a %s message (the clinic’s own words open nothing)',
        async (sender) => {
          await message(ds, { conv, sender, storedAgo: '1 minute' });
          await expect(isOpen()).resolves.toBe(false);
        },
      );

      it('the patient wrote to ANOTHER number of the clinic (the window is per business number)', async () => {
        const other = await conversation(T, C, A2);
        await message(ds, { conv: other, storedAgo: '1 minute' });
        await expect(isOpen(C, A)).resolves.toBe(false);
        await expect(isOpen(C, A2)).resolves.toBe(true);
      });

      it('another clinic’s ids never match (tenant isolation)', async () => {
        await message(ds, { conv, storedAgo: '1 minute' });
        const other = await tenant('win-other');
        await expect(windowOn(ds).isOpen(other, A, C)).resolves.toBe(false);
      });
    });

    describe('session time zones', () => {
      let qr: QueryRunner;
      afterEach(async () => {
        if (qr) {
          await qr.query(`RESET TIME ZONE`);
          await qr.release();
        }
      });

      it.each([
        'UTC',
        'Asia/Riyadh',
        'America/Los_Angeles',
        'Pacific/Kiritimati',
      ])(
        'writer and reader in the same zone (%s): boundaries hold',
        async (zone) => {
          qr = ds.createQueryRunner();
          await qr.connect();
          await qr.query(`SET TIME ZONE '${zone}'`);
          await message(qr, { conv, storedAgo: '23 hours' });
          await expect(windowOn(qr).isOpen(T, A, C)).resolves.toBe(true);
          await qr.query(`DELETE FROM messages WHERE "tenantId" = $1`, [T]);
          await message(qr, { conv, storedAgo: '25 hours' });
          await expect(windowOn(qr).isOpen(T, A, C)).resolves.toBe(false);
        },
      );

      it('a message written in UTC and read from a far zone is judged by its absolute send time', async () => {
        // Written by a UTC session: 25 h old in absolute time.
        await message(ds, { conv, sentAgo: '25 hours', storedAgo: '25 hours' });
        qr = ds.createQueryRunner();
        await qr.connect();
        // A reader 14 h ahead would see the zone-less created_at as recent;
        // the timestamptz send time keeps the verdict right.
        await qr.query(`SET TIME ZONE 'Pacific/Kiritimati'`);
        await expect(windowOn(qr).isOpen(T, A, C)).resolves.toBe(false);
      });
    });
  });

  // ──────────────────────── 2. Webhook ordering per kind ──────────────────────── //

  describe('webhook ordering is per event kind', () => {
    const E = 1_800_000_000; // event time, Unix seconds
    let T: string;
    let waba: string;
    let sync: WhatsappTemplateSyncService;
    let accountUpdates: WhatsappAccountUpdateService;

    beforeAll(async () => {
      T = await tenant('order');
      waba = `waba-order-${tag}`;
      await account(T, waba);
      sync = new WhatsappTemplateSyncService(
        ds.getRepository(WhatsappTemplate),
        ds.getRepository(WhatsappAccount),
        null as never,
        null as never,
      );
      accountUpdates = new WhatsappAccountUpdateService(
        ds.getRepository(WhatsappAccount),
      );
    });

    const template = async (): Promise<string> => {
      const providerId = `meta-${randomUUID().slice(0, 8)}`;
      await ds.query(
        `INSERT INTO whatsapp_templates ("tenantId", name, language, status, category, waba_id, provider_template_id,
                                         last_synced_at, status_event_at, category_event_at, components_event_at)
         VALUES ($1, $2, 'ar', 'pending_review', 'UTILITY', $3, $4,
                 to_timestamp($5), to_timestamp($5), to_timestamp($5), to_timestamp($5))`,
        [T, `tpl_${providerId.replace('-', '_')}`, waba, providerId, E - 3600],
      );
      return providerId;
    };
    const rowOf = async (providerId: string) =>
      (
        await ds.query(
          `SELECT status, category, last_synced_at, status_event_at, category_event_at
             FROM whatsapp_templates WHERE provider_template_id = $1`,
          [providerId],
        )
      )[0];
    const statusEvent = (templateId: string, event: string, time: number) =>
      sync.applyWebhookEvent({
        field: 'message_template_status_update',
        wabaId: waba,
        templateId,
        eventTime: time,
        event,
      });
    const categoryEvent = (
      templateId: string,
      category: string,
      time: number,
    ) =>
      sync.applyWebhookEvent({
        field: 'template_category_update',
        wabaId: waba,
        templateId,
        eventTime: time,
        category,
      });

    it('templates: a late APPROVED is applied after a NEWER category event arrived first', async () => {
      const id = await template();
      await expect(categoryEvent(id, 'MARKETING', E + 60)).resolves.toEqual({
        applied: true,
        rows: 1,
      });
      // Older, but of another kind: must not be dropped.
      await expect(statusEvent(id, 'APPROVED', E)).resolves.toEqual({
        applied: true,
        rows: 1,
      });
      const row = await rowOf(id);
      expect(row.status).toBe('approved');
      expect(row.category).toBe('MARKETING');
      // last_synced_at only ever moves forward.
      expect(new Date(row.last_synced_at).getTime()).toBe((E + 60) * 1000);
    });

    it('templates: a late event of the SAME kind is still dropped', async () => {
      const id = await template();
      await statusEvent(id, 'APPROVED', E + 60);
      await expect(statusEvent(id, 'PENDING', E)).resolves.toEqual({
        applied: false,
        reason: 'stale',
      });
      expect((await rowOf(id)).status).toBe('approved');
    });

    it('templates: an event older than the last full read from Meta is dropped, whatever its kind', async () => {
      const id = await template(); // all clocks at E - 3600 (a pull)
      await expect(
        statusEvent(id, 'REJECTED', E - 7200),
      ).resolves.toMatchObject({
        applied: false,
      });
      await expect(
        categoryEvent(id, 'MARKETING', E - 7200),
      ).resolves.toMatchObject({
        applied: false,
      });
      const row = await rowOf(id);
      expect(row.status).toBe('pending_review');
      expect(row.category).toBe('UTILITY');
    });

    it('templates: the category a late status event carries does not undo a newer recategorisation', async () => {
      const id = await template();
      await categoryEvent(id, 'MARKETING', E + 60);
      await sync.applyWebhookEvent({
        field: 'message_template_status_update',
        wabaId: waba,
        templateId: id,
        eventTime: E,
        event: 'APPROVED',
        category: 'UTILITY',
      });
      const row = await rowOf(id);
      expect(row.status).toBe('approved');
      expect(row.category).toBe('MARKETING');
    });

    it('accounts: a late violation is applied after a newer restriction; a late restriction is not', async () => {
      const accountWaba = `waba-acct-${tag}`;
      await account(T, accountWaba);
      const apply = (
        event: string,
        time: number,
        value: Record<string, unknown>,
      ) =>
        accountUpdates.apply(T, {
          wabaId: accountWaba,
          eventTime: time,
          event,
          value,
        });

      await expect(
        apply('ACCOUNT_RESTRICTION', E + 60, {
          restriction_info: [
            { restriction_type: 'RESTRICTED_BIZ_INITIATED_MESSAGING' },
          ],
        }),
      ).resolves.toMatchObject({ applied: true });
      await expect(
        apply('ACCOUNT_VIOLATION', E, {
          violation_info: { violation_type: 'SCAM' },
        }),
      ).resolves.toMatchObject({ applied: true });
      await expect(
        apply('DISABLED_UPDATE', E - 30, {
          ban_info: { waba_ban_state: 'SCHEDULE_FOR_DISABLE' },
        }),
      ).resolves.toMatchObject({ applied: true });
      // Same kind, older: dropped.
      await expect(
        apply('ACCOUNT_RESTRICTION', E, { restriction_info: [] }),
      ).resolves.toEqual({ applied: false, reason: 'stale' });

      const [row] = await ds.query(
        `SELECT meta_restrictions, meta_violation_type, meta_ban_state, meta_account_event_at
           FROM whatsapp_accounts WHERE waba_id = $1`,
        [accountWaba],
      );
      expect(row.meta_restrictions).toHaveLength(1);
      expect(row.meta_violation_type).toBe('SCAM');
      expect(row.meta_ban_state).toBe('SCHEDULE_FOR_DISABLE');
      expect(new Date(row.meta_account_event_at).getTime()).toBe(
        (E + 60) * 1000,
      );
    });
  });

  // ──────────────────────── 3. Creation budget concurrency ──────────────────────── //

  describe('per-WABA creation budget under concurrency', () => {
    it('twenty concurrent reservations against a limit of 3 grant exactly 3, on every path', async () => {
      const T = await tenant('budget');
      const waba = `waba-budget-${tag}`;
      const budget = new WhatsappTemplateCreateBudgetService(ds, {
        get: (k: string, d: unknown) =>
          k === 'WHATSAPP_TEMPLATE_CREATES_PER_HOUR' ? 3 : d,
      } as never);

      const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) =>
          budget.reserve(T, waba, i % 2 ? 'bulk' : 'single'),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
      const refused = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(refused).toHaveLength(17);
      expect(
        refused.every(
          (r) =>
            (r.reason as { publicContext?: { reason?: string } })?.publicContext
              ?.reason === 'WABA_CREATE_BUDGET_EXHAUSTED',
        ),
      ).toBe(true);
      const [{ n }] = await ds.query(
        `SELECT count(*)::int n FROM whatsapp_template_create_calls WHERE waba_id = $1`,
        [waba],
      );
      expect(n).toBe(3);
      await expect(budget.freeAt(waba)).resolves.toBeInstanceOf(Date);
      // Another WABA is untouched by this one's budget.
      await expect(budget.freeAt(`${waba}-other`)).resolves.toBeNull();
    });

    it('calls older than an hour no longer count', async () => {
      const T = await tenant('budget-old');
      const waba = `waba-budget-old-${tag}`;
      await ds.query(
        `INSERT INTO whatsapp_template_create_calls ("tenantId", waba_id, source, called_at)
         SELECT $1, $2, 'bulk', now() - interval '61 minutes' FROM generate_series(1, 100)`,
        [T, waba],
      );
      const budget = new WhatsappTemplateCreateBudgetService(ds, {
        get: (_k: string, d: unknown) => d,
      } as never);
      await expect(budget.freeAt(waba)).resolves.toBeNull();
      await expect(budget.reserve(T, waba, 'single')).resolves.toBeUndefined();
    });
  });
});
