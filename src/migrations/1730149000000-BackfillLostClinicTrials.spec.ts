import { BackfillLostClinicTrials1730149000000 } from './1730149000000-BackfillLostClinicTrials';

/**
 * Guards the SHAPE of the repair — which clinics it can touch. That the SQL
 * really restores a lost window and nothing else is proven against real
 * Postgres in `test/tenant-trial-billing-mode.e2e-spec.ts`.
 */
describe('BackfillLostClinicTrials migration (BAO-04, D-4)', () => {
  const run = async () => {
    const query = jest.fn(async () => []);
    const m = new BackfillLostClinicTrials1730149000000();
    await m.up({ query } as never);
    return { sql: String((query.mock.calls as unknown[][])[0][0]), query };
  };

  it('is one UPDATE that fills only clinics with NO window yet (never duplicates or extends one)', async () => {
    const { sql, query } = await run();
    expect(query).toHaveBeenCalledTimes(1);
    expect(sql).toContain('UPDATE "tenants" t');
    expect(sql).toMatch(/t\."trial_started_at" IS NULL/);
    expect(sql).not.toMatch(/SET[^;]*"trial_started_at" = now\(\)/);
  });

  it('restores the window its first approval would have stamped — only while it would still run', async () => {
    const { sql } = await run();
    expect(sql).toContain(`"action" = 'APPROVED'`);
    expect(sql).toMatch(/fa\.approved_at\s+\+ make_interval\(hours => \(SELECT days FROM duration\) \* 24\) > now\(\)/);
    // Exact days x 24h, never `days =>` (DST).
    expect(sql).not.toMatch(/make_interval\(days/);
  });

  it('touches only clinics whose subscriptions are all unpaid, abandoned and pre-approval', async () => {
    const { sql } = await run();
    expect(sql).toContain(`sub."status" IN ('PENDING_PAYMENT', 'CANCELLED')`);
    expect(sql).toContain(`sub."created_at" <= fa.approved_at`);
    expect(sql).toContain(`i."status" IN ('PAID', 'REFUNDED')`);
    // The clinic must actually HAVE such a row (the no-subscription case was
    // already covered by the earlier backfill).
    expect(sql).toMatch(/AND EXISTS \(\s*SELECT 1 FROM "subscriptions" sub/);
  });

  it('down() changes nothing', async () => {
    const m = new BackfillLostClinicTrials1730149000000();
    await expect(m.down()).resolves.toBeUndefined();
  });
});
