import {
  OffboardingAndAvailabilityIndexes1730192700000 as M,
  OFFBOARDING_AVAILABILITY_INDEXES,
} from './1730192700000-OffboardingAndAvailabilityIndexes';

describe('OffboardingAndAvailabilityIndexes migration (audit M-07, M-11)', () => {
  it('runs outside a transaction (CONCURRENTLY)', () =>
    expect(new M().transaction).toBe(false));

  it('builds the four indexes CONCURRENTLY, each validated, partial on the nullable FKs', async () => {
    const query = jest.fn().mockResolvedValue([{ indisvalid: true }]);
    await new M().up({ query } as never);
    const sql = query.mock.calls.map(([s]) => s as string);
    expect(sql.filter((s) => s.startsWith('CREATE'))).toEqual(
      OFFBOARDING_AVAILABILITY_INDEXES.map((i) => i.ddl),
    );
    expect(sql.filter((s) => s.includes('indisvalid'))).toHaveLength(4);
    for (const i of OFFBOARDING_AVAILABILITY_INDEXES)
      expect(i.ddl).toContain('CONCURRENTLY');
    expect(sql.join('\n')).not.toMatch(/UNIQUE|DROP/);
  });

  it('throws when a build is not valid', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ indisvalid: false }]);
    await expect(new M().up({ query } as never)).rejects.toThrow(/NOT valid/);
  });

  it('down drops all four', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await new M().down({ query } as never);
    expect(query.mock.calls.map(([s]) => s)).toEqual(
      [...OFFBOARDING_AVAILABILITY_INDEXES]
        .reverse()
        .map((i) => `DROP INDEX IF EXISTS "${i.name}"`),
    );
  });
});
