import { ReviewRequestDelaySettings1730058000000 } from './1730058000000-ReviewRequestDelaySettings';

describe('ReviewRequestDelaySettings migration', () => {
  it('adds the review_request_delay_minutes array column with a safe default', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await new ReviewRequestDelaySettings1730058000000().up({ query } as any);
    const sql = query.mock.calls.map(([statement]) => statement).join('\n');

    expect(sql).toContain(
      'ADD COLUMN "review_request_delay_minutes" integer[] NOT NULL DEFAULT \'{}\'',
    );
    expect(sql).toContain(
      "SELECT 1 FROM information_schema.columns\n          WHERE table_name = 'tenant_settings'\n            AND column_name = 'review_request_delay_minutes'",
    );
  });

  it('adds the nullable appointments.completed_at column', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await new ReviewRequestDelaySettings1730058000000().up({ query } as any);
    const sql = query.mock.calls.map(([statement]) => statement).join('\n');

    expect(sql).toContain(
      'ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "completed_at" timestamptz NULL',
    );
  });

  it('down is a no-op — additive columns are never dropped', async () => {
    await expect(
      new ReviewRequestDelaySettings1730058000000().down(),
    ).resolves.toBeUndefined();
  });
});
