import { ErrorCode } from '../../common/errors';
import { ATTRIBUTION_WINDOW_MS, isLandingPath } from './attribution.constants';
import { AttributionService } from './attribution.service';

const VISIT = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-06T07:00:00Z');

function make(env: Record<string, string> = {}) {
  const dataSource = { query: jest.fn().mockResolvedValue([]) };
  const config = {
    get: (k: string) =>
      ({
        ATTRIBUTION_ENABLED: 'true',
        JWT_ACCESS_SECRET: 'unit-test-secret',
        ...env,
      })[k],
  };
  const service = new AttributionService(dataSource as never, config as never);
  return { service, dataSource };
}

describe('AttributionService — the zb_attr cookie', () => {
  it('round-trips a signed visit', () => {
    const { service } = make();
    const value = service.sign(VISIT, NOW);
    expect(service.verify(value, NOW)).toEqual({
      visitId: VISIT,
      issuedAt: NOW,
    });
  });

  it('rejects a tampered visit id, timestamp or signature', () => {
    const { service } = make();
    const [v, id, ts, mac] = service.sign(VISIT, NOW).split('.');
    const other = '22222222-2222-4222-8222-222222222222';
    expect(service.verify([v, other, ts, mac].join('.'), NOW)).toBeNull();
    expect(
      service.verify([v, id, `${Number(ts) + 1}`, mac].join('.'), NOW),
    ).toBeNull();
    expect(service.verify([v, id, ts, `${mac}x`].join('.'), NOW)).toBeNull();
    expect(service.verify('garbage', NOW)).toBeNull();
    expect(service.verify('', NOW)).toBeNull();
  });

  it('is not valid under another secret', () => {
    const value = make().service.sign(VISIT, NOW);
    expect(
      make({ JWT_ACCESS_SECRET: 'another-secret' }).service.verify(value, NOW),
    ).toBeNull();
  });

  it('counts for 30 days and not a moment longer', () => {
    const { service } = make();
    const value = service.sign(VISIT, NOW);
    const inside = new Date(NOW.getTime() + ATTRIBUTION_WINDOW_MS);
    const outside = new Date(NOW.getTime() + ATTRIBUTION_WINDOW_MS + 1_000);
    expect(service.verify(value, inside)).not.toBeNull();
    expect(service.verify(value, outside)).toBeNull();
  });
});

describe('AttributionService — a visit', () => {
  it('needs exactly one of a code and utm tags, and a relative landing path', async () => {
    const { service } = make();
    await expect(service.captureVisit({}, undefined)).rejects.toMatchObject({
      code: ErrorCode.UNPROCESSABLE_ENTITY,
    });
    await expect(
      service.captureVisit(
        { code: 'a1B2c3D4e5', utm: { source: 'x' } },
        undefined,
      ),
    ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    await expect(
      service.captureVisit({ utm: { source: 'x' } }, undefined),
    ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    for (const bad of [
      'https://evil.example/',
      '//evil.example',
      '/a/../b',
      '/a?x=1',
      '/a#b',
      'clinics',
    ]) {
      await expect(
        service.captureVisit(
          { utm: { source: 'x' }, landingPath: bad },
          undefined,
        ),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    }
  });

  it('an unknown or malformed code is a quiet nothing: no cookie, no row, the fallback path', async () => {
    const { service, dataSource } = make();
    const none = await service.captureVisit({ code: 'a1B2c3D4e5' }, undefined);
    expect(none).toEqual({ redirectPath: '/' });
    const malformed = await service.captureVisit(
      { code: "x' OR 1=1", landingPath: '/ar/clinics' },
      undefined,
    );
    expect(malformed).toEqual({ redirectPath: '/ar/clinics' });
    expect(
      dataSource.query.mock.calls.every(
        ([sql]) => !String(sql).includes('INSERT'),
      ),
    ).toBe(true);
  });

  it('a link still opens its page while ATTRIBUTION_ENABLED is off, without counting', async () => {
    const { service, dataSource } = make({ ATTRIBUTION_ENABLED: 'false' });
    dataSource.query.mockResolvedValue([
      {
        id: 'l1',
        tenant_id: 't1',
        target_type: 'CLINIC',
        utm_source: 's',
        utm_medium: 'm',
        utm_campaign: 'c',
        utm_content: null,
        clinic_slug: 'noor-dental',
        doctor_slug: null,
        service_slug: null,
      },
    ]);
    const out = await service.captureVisit({ code: 'a1B2c3D4e5' }, undefined);
    expect(out).toEqual({ redirectPath: '/clinics/noor-dental' });
    expect(dataSource.query.mock.calls.every(([sql]) => !String(sql).includes('INSERT'))).toBe(true);
  });

  it('does nothing while ATTRIBUTION_ENABLED is off', async () => {
    const { service, dataSource } = make({ ATTRIBUTION_ENABLED: 'false' });
    const out = await service.captureVisit(
      { utm: { source: 'instagram' }, landingPath: '/ar/clinics/noor' },
      undefined,
    );
    expect(out).toEqual({ redirectPath: '/ar/clinics/noor' });
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it('stores no ip or name: the visitor is a hash that differs from day to day', async () => {
    const { service, dataSource } = make();
    dataSource.query.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('INSERT') ? [{ id: VISIT }] : []),
    );
    const insertParams = () =>
      dataSource.query.mock.calls
        .filter(([sql]) =>
          String(sql).includes('INSERT INTO attribution_visits'),
        )
        .map(([, p]) => p as unknown[]);
    const dto = { utm: { source: 'instagram' }, landingPath: '/ar/blog' };
    await service.captureVisit(dto, 'guest-1', NOW);
    await service.captureVisit(dto, 'guest-1', NOW);
    await service.captureVisit(
      dto,
      'guest-1',
      new Date(NOW.getTime() + 86_400_000),
    );
    const hashes = insertParams().map((p) => p[7]);
    expect(hashes[0]).toBe(hashes[1]); // same browser, same day
    expect(hashes[2]).not.toBe(hashes[0]); // next day: a different visitor
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(insertParams())).not.toContain('guest-1');
  });
});

describe('AttributionService — a booking', () => {
  it('never throws, whatever the cookie or the database does', async () => {
    const { service, dataSource } = make();
    await expect(
      service.recordBooking(undefined, 'a', 'PUBLIC'),
    ).resolves.toBeUndefined();
    await expect(
      service.recordBooking('garbage', 'a', 'PUBLIC'),
    ).resolves.toBeUndefined();
    dataSource.query.mockRejectedValue(new Error('db down'));
    const cookie = service.sign(VISIT, new Date());
    await expect(
      service.recordBooking(cookie, 'a', 'PATIENT'),
    ).resolves.toBeUndefined();
  });

  it('records nothing while the flag is off', async () => {
    const { service, dataSource } = make({ ATTRIBUTION_ENABLED: 'false' });
    await service.recordBooking(service.sign(VISIT, new Date()), 'a', 'PUBLIC');
    expect(dataSource.query).not.toHaveBeenCalled();
  });
});

describe('isLandingPath', () => {
  it.each([
    '/',
    '/ar/clinics/noor-dental',
    '/en/doctors/dr-amal',
    '/clinics/a/services/b',
  ])('accepts %s', (p) => expect(isLandingPath(p)).toBe(true));
  it.each([
    '',
    'ar/clinics',
    '//x',
    'http://x',
    '/a?b=1',
    '/a b',
    `/${'a'.repeat(300)}`,
    '/..',
  ])('rejects %s', (p) => expect(isLandingPath(p)).toBe(false));
});
