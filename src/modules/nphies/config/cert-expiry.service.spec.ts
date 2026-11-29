import {
  NphiesCertificateExpiryService,
  certExpirySeverity,
  DEFAULT_CERT_EXPIRY_THRESHOLDS,
} from './cert-expiry.service';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const inDays = (d: number) => new Date(NOW.getTime() + d * 86_400_000 + 1000);

describe('certExpirySeverity (T167, R-24 planning defaults)', () => {
  const t = DEFAULT_CERT_EXPIRY_THRESHOLDS;
  const sev = (
    daysToExpiry: number,
    productionEnabled = false,
    environment = 'oba',
  ) =>
    certExpirySeverity({
      daysToExpiry,
      productionEnabled,
      environment,
      thresholds: t,
    });

  it('is silent at or above the SEV3 window', () => {
    expect(sev(30)).toBeNull();
    expect(sev(400)).toBeNull();
  });
  it('SEV3 under 30 days, SEV2 under 7 days', () => {
    expect(sev(29)).toBe('SEV3');
    expect(sev(7)).toBe('SEV3');
    expect(sev(6)).toBe('SEV2');
    expect(sev(0)).toBe('SEV2');
  });
  it('SEV1 only when expired while production is enabled on a production profile', () => {
    expect(sev(-1, true, 'production')).toBe('SEV1');
    expect(sev(-1, false, 'production')).toBe('SEV2'); // not enabled: no live traffic is failing
    expect(sev(-1, true, 'oba')).toBe('SEV2'); // production_enabled is meaningless outside production
  });
});

describe('NphiesCertificateExpiryService (T167)', () => {
  const build = (
    rows: Array<Record<string, unknown>>,
    env: Record<string, unknown> = {},
  ) => {
    const query = jest.fn(async () => rows);
    const svc = new NphiesCertificateExpiryService(
      { query } as never,
      { get: (k: string) => env[k] } as never,
    );
    return { svc, query };
  };
  const row = (
    id: string,
    days: number,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    provider_profile_id: `profile-${id}`,
    not_after: inDays(days),
    environment: 'production',
    production_enabled: true,
    ...extra,
  });

  it('reports the minimum days and one alert per certificate on the synthetic dates', async () => {
    const { svc } = build([
      row('a', 90),
      row('b', 20),
      row('c', 3),
      row('d', -2),
    ]);
    const r = await svc.scan(NOW);
    expect(r.scanned).toBe(4);
    expect(r.minDaysToExpiry).toBe(-2);
    expect(r.alerts.map((a) => [a.credentialId, a.severity])).toEqual([
      ['b', 'SEV3'],
      ['c', 'SEV2'],
      ['d', 'SEV1'],
    ]);
  });

  it('has no minimum (not a fake zero) when no ACTIVE certificate exists', async () => {
    const { svc } = build([]);
    await expect(svc.scan(NOW)).resolves.toEqual({
      scanned: 0,
      minDaysToExpiry: null,
      alerts: [],
    });
  });

  it('reads thresholds from configuration, never narrower than the SEV2 window allows', async () => {
    const { svc } = build([row('a', 40)], {
      NPHIES_CERT_WARN_SEV3_DAYS: 60,
      NPHIES_CERT_WARN_SEV2_DAYS: 14,
    });
    expect(svc.thresholds()).toEqual({ sev3Days: 60, sev2Days: 14 });
    expect((await svc.scan(NOW)).alerts[0].severity).toBe('SEV3');
    const bad = build([], {
      NPHIES_CERT_WARN_SEV3_DAYS: 10,
      NPHIES_CERT_WARN_SEV2_DAYS: 50,
    }).svc;
    expect(bad.thresholds()).toEqual({ sev3Days: 10, sev2Days: 10 });
  });

  it('never selects key material, chain or subject: the SQL names validity columns only', async () => {
    const { svc, query } = build([]);
    await svc.scan(NOW);
    const sql = String((query.mock.calls as unknown[][])[0][0]);
    expect(sql).not.toMatch(
      /private_key|certificate_chain|passphrase|subject|serial/i,
    );
    expect(sql).toMatch(/not_after/);
  });

  it('alert lines carry ids and a day count only', async () => {
    const { svc } = build([row('c', 3, { provider_profile_id: 'p-1' })]);
    const lines: string[] = [];
    const spy = jest
      .spyOn(
        (svc as unknown as { logger: { error: (m: string) => void } }).logger,
        'error',
      )
      .mockImplementation((m: string) => void lines.push(m));
    await svc.scan(NOW);
    spy.mockRestore();
    expect(lines).toEqual([
      '[nphies-alert] NPHIES_CERT_EXPIRY severity=SEV2 credential=c profile=p-1 days=3',
    ]);
  });
});
