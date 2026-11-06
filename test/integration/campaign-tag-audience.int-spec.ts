/**
 * REAL-DATABASE integration test — the CRM-tag campaign audience filter, run against the actual
 * SQL on a database built from the FULL migration chain (so it also proves the two new migrations
 * apply cleanly on top of everything before them).
 *
 * What a mocked unit test cannot prove and this does:
 *   - ANY (OR) / ALL (AND) over `customer_tag_relations`, and that a customer holding several of the
 *     selected tags is ONE audience row, not one per tag
 *   - tenant isolation: another clinic's tag id (or customers) never reaches the audience
 *   - a tag deleted after the campaign was saved NARROWS the audience — never widens it to everyone
 *   - tags changing on customers after save are picked up by the next resolution (live, not frozen)
 *   - the filter ANDs with a saved segment, soft-deleted customers are excluded
 *   - keyset resolution and offset preview pages cover the audience exactly once, with no duplicates
 *   - legacy campaigns (no tag columns written) read back as "no tag filter"
 *
 * Throwaway database created from DATABASE_URL; dropped afterwards. Under CI / REQUIRE_TESTCONTAINERS a
 * missing database is a failure, not a skip (test/utils/require-infra.ts).
 *
 * Run: DATABASE_URL=postgres://... npx jest --config test/jest-integration.json test/integration/campaign-tag-audience.int-spec.ts
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { CustomerSegment } from '../../src/entities/CRM/CustomerSegment';
import { CustomerSegmentService } from '../../src/modules/crm/customer-segment.service';
import { SegmentQueryBuilder } from '../../src/modules/crm/segment-query.builder';
import {
  SegmentField,
  SegmentOperator,
} from '../../src/modules/crm/segment.constants';
import { infraUnavailable } from '../utils/require-infra';
import { PgFactory } from './support/pg-factory';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_TAG_AUDIENCE ??
  'ziyarati_inttest_tag_audience';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource;
let factory: PgFactory;
let service: CustomerSegmentService;
let available = false;

beforeAll(async () => {
  if (!BASE) {
    infraUnavailable('A Postgres (DATABASE_URL)');
    return;
  }
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();

  ds = new DataSource({
    type: 'postgres',
    url: testUrl,
    entities: [join(process.cwd(), 'src', 'entities', '**', '!(*.spec).ts')],
    migrations: [join(process.cwd(), 'src', 'migrations', '!(*.spec).{ts,js}')],
    migrationsTransactionMode: 'each',
    synchronize: false,
    logging: false,
  });
  await ds.initialize();
  await ds.runMigrations();
  factory = new PgFactory(ds);
  await factory.load();
  service = new CustomerSegmentService(
    ds.getRepository(CustomerSegment),
    ds,
    new SegmentQueryBuilder(),
  );
  available = true;
}, 300_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  if (!BASE) return;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect().catch(() => undefined);
  await admin
    .query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`)
    .catch(() => undefined);
  await admin.end().catch(() => undefined);
}, 60_000);

const runIf = (name: string, fn: () => Promise<void>, timeout = 60_000) =>
  it(
    name,
    async () => {
      if (!available) return;
      await fn();
    },
    timeout,
  );

interface Clinic {
  tenantId: string;
  tags: Record<'vip' | 'botox' | 'laser', string>;
  /** name → customer id */
  customers: Record<string, string>;
}

/**
 * A clinic with three tags and customers:
 *   ann  → vip + botox     bob → vip          cat → botox
 *   dan  → (no tags)       eve → vip + botox + laser (marketing opted OUT)
 *   gone → vip + botox, but soft-deleted
 */
async function seedClinic(): Promise<Clinic> {
  const w = factory.world();
  const tenantId = await w.make('tenants');
  const tag = (name: string) => w.make('customer_tags', { tenantId, name });
  const tags = {
    vip: await tag(`vip-${randomUUID().slice(0, 6)}`),
    botox: await tag(`botox-${randomUUID().slice(0, 6)}`),
    laser: await tag(`laser-${randomUUID().slice(0, 6)}`),
  };
  const cust = (
    full_name: string,
    extra: Record<string, unknown> = {},
  ): Promise<string> =>
    w.make('customers', {
      tenantId,
      full_name,
      marketing_opt_in: true,
      ...extra,
    });
  const customers = {
    ann: await cust('Ann'),
    bob: await cust('Bob'),
    cat: await cust('Cat'),
    dan: await cust('Dan'),
    eve: await cust('Eve', { marketing_opt_in: false }),
    gone: await cust('Gone', { deleted_at: new Date() }),
  };
  const link = async (c: keyof typeof customers, ...t: string[]) => {
    for (const tagId of t) {
      await ds.query(
        `INSERT INTO customer_tag_relations ("customerId","tagId") VALUES ($1,$2)`,
        [customers[c], tagId],
      );
    }
  };
  await link('ann', tags.vip, tags.botox);
  await link('bob', tags.vip);
  await link('cat', tags.botox);
  await link('eve', tags.vip, tags.botox, tags.laser);
  await link('gone', tags.vip, tags.botox);
  return { tenantId, tags, customers };
}

async function resolveAll(
  tenantId: string,
  criteria: Parameters<CustomerSegmentService['resolveAudience']>[1],
  pageSize = 500,
): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await service.resolveAudience(
      tenantId,
      criteria,
      cursor,
      pageSize,
    );
    out.push(...page.customerIds);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

const sorted = (ids: string[]) => [...ids].sort();

describe('campaign CRM-tag audience (real Postgres)', () => {
  runIf(
    'no tags = no tag filter: every live customer of the tenant (legacy behaviour)',
    async () => {
      const c = await seedClinic();
      const ids = await resolveAll(c.tenantId, {});
      expect(sorted(ids)).toEqual(
        sorted(
          Object.entries(c.customers)
            .filter(([k]) => k !== 'gone')
            .map(([, v]) => v),
        ),
      );
      expect(await service.countAudience(c.tenantId, { tagIds: [] })).toBe(5);
    },
  );

  runIf(
    'a single tag selects exactly its holders (soft-deleted customers excluded)',
    async () => {
      const c = await seedClinic();
      const ids = await resolveAll(c.tenantId, {
        tagIds: [c.tags.vip],
        tagMatch: 'ANY',
      });
      expect(sorted(ids)).toEqual(
        sorted([c.customers.ann, c.customers.bob, c.customers.eve]),
      );
    },
  );

  runIf(
    'ANY (OR): union of the tags, and a customer holding several is ONE row',
    async () => {
      const c = await seedClinic();
      const criteria = {
        tagIds: [c.tags.vip, c.tags.botox],
        tagMatch: 'ANY' as const,
      };
      const ids = await resolveAll(c.tenantId, criteria);
      expect(new Set(ids).size).toBe(ids.length); // no duplicates
      expect(sorted(ids)).toEqual(
        sorted([
          c.customers.ann,
          c.customers.bob,
          c.customers.cat,
          c.customers.eve,
        ]),
      );
      expect(await service.countAudience(c.tenantId, criteria)).toBe(4);
    },
  );

  runIf('ALL (AND): only customers holding every selected tag', async () => {
    const c = await seedClinic();
    const both = await resolveAll(c.tenantId, {
      tagIds: [c.tags.vip, c.tags.botox],
      tagMatch: 'ALL',
    });
    expect(sorted(both)).toEqual(sorted([c.customers.ann, c.customers.eve]));

    const three = await resolveAll(c.tenantId, {
      tagIds: [c.tags.vip, c.tags.botox, c.tags.laser],
      tagMatch: 'ALL',
    });
    expect(three).toEqual([c.customers.eve]);
  });

  runIf(
    'a repeated tag id neither duplicates rows nor breaks ALL',
    async () => {
      const c = await seedClinic();
      const ids = await resolveAll(c.tenantId, {
        tagIds: [c.tags.vip, c.tags.vip, c.tags.botox, c.tags.botox],
        tagMatch: 'ALL',
      });
      expect(sorted(ids)).toEqual(sorted([c.customers.ann, c.customers.eve]));
    },
  );

  runIf(
    'tenant isolation: another clinic’s tag is rejected on save/preview and matches nobody on resolve',
    async () => {
      const a = await seedClinic();
      const b = await seedClinic();

      await expect(
        service.assertTagsBelongToTenant(a.tenantId, [b.tags.vip]),
      ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
      await expect(
        service.previewAudience(a.tenantId, { tagIds: [b.tags.vip] }, 1, 10),
      ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
      // a mix of own + foreign is rejected as a whole
      await expect(
        service.assertTagsBelongToTenant(a.tenantId, [a.tags.vip, b.tags.vip]),
      ).rejects.toBeDefined();

      // Even if a foreign id reached resolution (it cannot via the API), SQL scopes the tag to the tenant.
      expect(
        await resolveAll(a.tenantId, { tagIds: [b.tags.vip], tagMatch: 'ANY' }),
      ).toEqual([]);
      expect(
        await resolveAll(a.tenantId, { tagIds: [b.tags.vip], tagMatch: 'ALL' }),
      ).toEqual([]);

      // and clinic B's customers never appear in clinic A's audience
      const aIds = await resolveAll(a.tenantId, {
        tagIds: [a.tags.vip],
        tagMatch: 'ANY',
      });
      for (const id of Object.values(b.customers))
        expect(aIds).not.toContain(id);
    },
  );

  runIf(
    'a tag deleted after the campaign was saved only NARROWS the audience (never widens to everyone)',
    async () => {
      const c = await seedClinic();
      await ds.query(`DELETE FROM customer_tags WHERE id = $1`, [c.tags.laser]);

      // ANY over {vip, deleted}: just the vip holders
      expect(
        sorted(
          await resolveAll(c.tenantId, {
            tagIds: [c.tags.vip, c.tags.laser],
            tagMatch: 'ANY',
          }),
        ),
      ).toEqual(sorted([c.customers.ann, c.customers.bob, c.customers.eve]));

      // ALL over {vip, deleted}: nobody can hold a deleted tag → empty
      expect(
        await resolveAll(c.tenantId, {
          tagIds: [c.tags.vip, c.tags.laser],
          tagMatch: 'ALL',
        }),
      ).toEqual([]);

      // a filter whose ONLY tag was deleted: empty — not "no filter → all customers"
      expect(
        await resolveAll(c.tenantId, {
          tagIds: [c.tags.laser],
          tagMatch: 'ANY',
        }),
      ).toEqual([]);
      expect(
        await service.countAudience(c.tenantId, {
          tagIds: [c.tags.laser],
          tagMatch: 'ANY',
        }),
      ).toBe(0);
    },
  );

  runIf(
    'customer tags changing after save are picked up on the next resolution (live, not frozen)',
    async () => {
      const c = await seedClinic();
      const criteria = { tagIds: [c.tags.laser], tagMatch: 'ANY' as const };
      expect(await resolveAll(c.tenantId, criteria)).toEqual([c.customers.eve]);

      await ds.query(
        `INSERT INTO customer_tag_relations ("customerId","tagId") VALUES ($1,$2)`,
        [c.customers.dan, c.tags.laser],
      );
      await ds.query(
        `DELETE FROM customer_tag_relations WHERE "customerId" = $1 AND "tagId" = $2`,
        [c.customers.eve, c.tags.laser],
      );
      expect(await resolveAll(c.tenantId, criteria)).toEqual([c.customers.dan]);
    },
  );

  runIf(
    'the tag filter ANDs with a saved segment (existing filter untouched)',
    async () => {
      const c = await seedClinic();
      const segment = await service.create(c.tenantId, await anyUserId(), {
        name: `opted-in-${randomUUID().slice(0, 6)}`,
        match: 'ALL',
        rules: [
          {
            field: SegmentField.MARKETING_CONSENT,
            op: SegmentOperator.IS_TRUE,
          },
        ],
      });

      // segment alone (no tags) → all opted-in live customers; identical to the pre-existing resolve()
      const segOnly = await resolveAll(c.tenantId, { segmentId: segment.id });
      const legacy: string[] = [];
      let cur: string | null = null;
      do {
        const p = await service.resolve(c.tenantId, segment.id, cur, 500);
        legacy.push(...p.customerIds);
        cur = p.nextCursor;
      } while (cur);
      expect(sorted(segOnly)).toEqual(sorted(legacy));

      // segment ∩ tag: eve holds vip but is opted out → dropped
      const both = await resolveAll(c.tenantId, {
        segmentId: segment.id,
        tagIds: [c.tags.vip],
        tagMatch: 'ANY',
      });
      expect(sorted(both)).toEqual(sorted([c.customers.ann, c.customers.bob]));

      // another tenant's segment can never be used
      const other = await seedClinic();
      await expect(
        service.countAudience(other.tenantId, { segmentId: segment.id }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    },
  );

  runIf(
    'preview: server-computed counts, paginated sample with no duplicates, id + name only',
    async () => {
      const c = await seedClinic();
      const criteria = {
        tagIds: [c.tags.vip, c.tags.botox],
        tagMatch: 'ANY' as const,
      };
      const p1 = await service.previewAudience(c.tenantId, criteria, 1, 3);
      const p2 = await service.previewAudience(c.tenantId, criteria, 2, 3);

      expect(p1.count).toBe(4);
      expect(p1.consentEligibleCount).toBe(3); // eve opted out
      expect(p1.sample).toHaveLength(3);
      expect(p2.sample).toHaveLength(1);
      const seen = [...p1.sample, ...p2.sample].map((r) => r.id);
      expect(new Set(seen).size).toBe(4);
      expect(Object.keys(p1.sample[0]).sort()).toEqual(['fullName', 'id']); // no phone / email
      expect(p1.sample.map((r) => r.fullName)).toEqual(['Ann', 'Bob', 'Cat']);

      const none = await service.previewAudience(
        c.tenantId,
        { tagIds: [c.tags.laser, c.tags.vip], tagMatch: 'ALL' },
        1,
        10,
      );
      expect(none.count).toBe(1);
      const empty = await service.previewAudience(
        c.tenantId,
        { tagIds: [await emptyTag(c.tenantId)], tagMatch: 'ANY' },
        1,
        10,
      );
      expect(empty.count).toBe(0);
      expect(empty.sample).toEqual([]);
    },
  );

  runIf(
    'keyset resolution in small windows covers the audience exactly once',
    async () => {
      const c = await seedClinic();
      const criteria = {
        tagIds: [c.tags.vip, c.tags.botox],
        tagMatch: 'ANY' as const,
      };
      const windowed = await resolveAll(c.tenantId, criteria, 1);
      const whole = await resolveAll(c.tenantId, criteria, 500);
      expect(windowed).toEqual(whole);
      expect(new Set(windowed).size).toBe(windowed.length);
    },
  );

  runIf(
    'migration: a campaign written WITHOUT the new columns reads back as "no tag filter"; bad match is refused',
    async () => {
      const w = factory.world();
      await w.make('tenants');
      const campaignId = await w.make('campaigns');
      const [row] = await ds.query(
        `SELECT audience_tag_ids, audience_tag_match FROM campaigns WHERE id = $1`,
        [campaignId],
      );
      expect(row.audience_tag_ids).toEqual([]);
      expect(row.audience_tag_match).toBe('ANY');

      await expect(
        ds.query(
          `UPDATE campaigns SET audience_tag_match = 'XOR' WHERE id = $1`,
          [campaignId],
        ),
      ).rejects.toMatchObject({ driverError: { code: '23514' } });
    },
  );

  runIf('migration: the tag-leading index exists and is valid', async () => {
    const [row] = await ds.query(
      `SELECT i.indisvalid FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname = 'IX_customer_tag_relations_tag'`,
    );
    expect(row?.indisvalid).toBe(true);
  });

  runIf(
    'the tag-side index serves "customers holding tag X" (planner can start from the tag)',
    async () => {
      const c = await seedClinic();
      await ds.query(`SET enable_seqscan = off`);
      const plan: { 'QUERY PLAN': string }[] = await ds.query(
        `EXPLAIN SELECT 1 FROM customer_tag_relations WHERE "tagId" = $1`,
        [c.tags.vip],
      );
      await ds.query(`RESET enable_seqscan`);
      expect(plan.map((r) => r['QUERY PLAN']).join('\n')).toContain(
        'IX_customer_tag_relations_tag',
      );
    },
  );
});

async function anyUserId(): Promise<string> {
  const w = factory.world();
  await w.make('tenants');
  return w.make('users');
}

async function emptyTag(tenantId: string): Promise<string> {
  const [{ id }] = await ds.query(
    `INSERT INTO customer_tags ("tenantId", name) VALUES ($1, $2) RETURNING id`,
    [tenantId, `empty-${randomUUID().slice(0, 6)}`],
  );
  return id;
}
