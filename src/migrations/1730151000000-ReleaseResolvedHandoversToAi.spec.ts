import { ReleaseResolvedHandoversToAi1730151000000 } from './1730151000000-ReleaseResolvedHandoversToAi';

/**
 * Guards the SHAPE of the repair — which conversations it can touch. That the
 * SQL really repairs a stuck chat was proven against real Postgres on an
 * isolated stack (stuck HUMAN/HANDED_OVER row repaired, re-run a no-op, the
 * assistant answered afterwards).
 */
describe('ReleaseResolvedHandoversToAi migration', () => {
  const run = async () => {
    const query = jest.fn(async () => []);
    await new ReleaseResolvedHandoversToAi1730151000000().up({
      query,
    } as never);
    return (query.mock.calls as unknown[][]).map((c) => String(c[0]));
  };

  it('is exactly two UPDATEs: the AI session, then the conversation', async () => {
    const sql = await run();
    expect(sql).toHaveLength(2);
    expect(sql[0]).toContain('UPDATE "ai_conversations"');
    expect(sql[1]).toContain('UPDATE "conversations"');
  });

  it('acts only when the MOST RECENT handover request is RESOLVED', async () => {
    for (const s of await run()) {
      expect(s).toMatch(
        /ORDER BY h\."created_at" DESC\s+LIMIT 1\s+\) = 'RESOLVED'/,
      );
      // Never an open, rejected or absent request.
      expect(s).not.toMatch(/'(PENDING|ASSIGNED|ACCEPTED|REJECTED)'/);
    }
  });

  it('only flips the stuck values, in the right direction', async () => {
    const [ai, conv] = await run();
    expect(ai).toContain(`SET "status" = 'ACTIVE'`);
    expect(ai).toContain(`a."status" = 'HANDED_OVER'`);
    expect(conv).toContain(`"owner_type" = 'AI'`);
    expect(conv).toContain(`c."owner_type" = 'HUMAN'`);
  });

  it("never touches a web guest's AI session (a different tenant than the conversation)", async () => {
    const [ai] = await run();
    expect(ai).toContain('a."tenantId" = c."tenantId"');
  });

  it("does not touch the clinic's own pause switches", async () => {
    for (const s of await run()) {
      expect(s).not.toMatch(/ai_mode|ai_paused_until/);
    }
  });

  it('down() changes nothing', async () => {
    await expect(
      new ReleaseResolvedHandoversToAi1730151000000().down(),
    ).resolves.toBeUndefined();
  });
});
