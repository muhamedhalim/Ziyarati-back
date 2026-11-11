import { PublicDiscoveryService } from './public-discovery.service';

const ID = '11111111-1111-4111-8111-111111111111';

function build(rows: unknown[]) {
  const query = jest.fn().mockResolvedValue(rows);
  return {
    service: new PublicDiscoveryService({ query } as never, {} as never),
    query,
  };
}

describe('PublicDiscoveryService.resolveClinicLogoSource', () => {
  it('returns tenant + key for an eligible clinic with a stored logo', async () => {
    const key = `${ID}/clinic_logo/x.png`;
    const { service } = build([{ id: ID, logo_url: key }]);
    await expect(service.resolveClinicLogoSource(ID)).resolves.toEqual({
      tenantId: ID,
      storageKey: key,
    });
  });
  it.each([
    ['unknown / ineligible clinic', []],
    ['no logo', [{ id: ID, logo_url: null }]],
    ['legacy external URL', [{ id: ID, logo_url: 'https://x.com/l.png' }]],
    [
      'key outside the logo segment',
      [{ id: ID, logo_url: `${ID}/documents/x.pdf` }],
    ],
  ])('returns null for %s (one indistinguishable 404)', async (_n, rows) => {
    const { service } = build(rows as unknown[]);
    await expect(service.resolveClinicLogoSource(ID)).resolves.toBeNull();
  });
  it('re-checks eligibility in SQL and accepts a slug', async () => {
    const { service, query } = build([]);
    await service.resolveClinicLogoSource('noor-dental');
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/approval_status = 'APPROVED'/);
    expect(sql).toMatch(/public_booking_enabled, false\) = true/);
    expect(sql).toMatch(/t\.slug = \$1/);
    expect(params).toEqual(['noor-dental']);
  });
});
