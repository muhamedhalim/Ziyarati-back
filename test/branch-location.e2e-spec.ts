/**
 * Branch map location — over real HTTP against real Postgres + Redis.
 *
 * WHAT THIS PINS
 *  1. A branch can carry a map-picked point (`latitude`/`longitude`) and the
 *     structured address pieces (`district`, `postalCode`, `countryCode`), they
 *     persist and come back as NUMBERS, and a branch created the old way (or
 *     inserted by SQL before the migration) still lists, renames and edits.
 *  2. Validation: range, type, precision, the lat/lng PAIR rule, and the
 *     `forbidNonWhitelisted` pipe (no tenant id from the client). The database
 *     CHECKs refuse the same bad data even if the API were bypassed.
 *  3. Authorization and tenant isolation, for the branch write AND for the
 *     geocode proxy.
 *  4. The geocode proxy end to end against a LOCAL stub standing in for
 *     Geoapify (no paid call is ever made): normalised output, provider
 *     failures mapped to a kind, the key never in a response, per-clinic rate
 *     limit that does not bleed across clinics.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { randomUUID } from 'node:crypto';

// Must be set BEFORE the app (and its ConfigModule) is created.
const STUB_KEY = 'STUB-GEOAPIFY-KEY-do-not-leak';
process.env.GEOAPIFY_API_KEY = STUB_KEY;
process.env.GEOCODER_RATE_LIMIT_PER_MIN = '8';
process.env.GEOCODER_TIMEOUT_MS = '1500';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

import { Role } from '../src/entities/Auth&RBAC/Role';
import { User } from '../src/entities/Auth&RBAC/User';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const SUITE = randomUUID().slice(0, 8);

type StubMode = 'ok' | 'rate_limited' | 'error' | 'slow' | 'garbage';

const FEATURE = {
  type: 'Feature',
  properties: {
    lat: 24.7136,
    lon: 46.6753,
    formatted: '7 King Fahd Road, Al Olaya, Riyadh 12211, Saudi Arabia',
    country: 'Saudi Arabia',
    country_code: 'sa',
    city: 'Riyadh',
    suburb: 'Al Olaya',
    street: 'King Fahd Road',
    housenumber: '7',
    postcode: '12211',
  },
};

describe('Branch map location (e2e)', () => {
  let e2e: E2eApp;
  let ownerA: OwnerFixture;
  let ownerB: OwnerFixture;
  let ownerC: OwnerFixture;
  let receptionistToken: string;
  let stub: http.Server;
  let stubMode: StubMode = 'ok';
  const stubHits: string[] = [];

  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);

  beforeAll(async () => {
    stub = http.createServer((req, res) => {
      stubHits.push(req.url ?? '');
      if (stubMode === 'slow') return; // never answers: forces the proxy timeout
      if (stubMode === 'rate_limited') {
        res.writeHead(429).end();
        return;
      }
      if (stubMode === 'error') {
        res.writeHead(500).end();
        return;
      }
      if (stubMode === 'garbage') {
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end('<html>nope</html>');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ type: 'FeatureCollection', features: [FEATURE] }),
      );
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
    process.env.GEOAPIFY_API_BASE = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

    e2e = await createE2eApp();
    ownerA = await createOwnerFixture(e2e, 'loca');
    ownerB = await createOwnerFixture(e2e, 'locb');
    ownerC = await createOwnerFixture(e2e, 'locc');

    const role = await e2e.dataSource
      .getRepository(Role)
      .createQueryBuilder('r')
      .where('r.slug = :slug', { slug: ROLE.RECEPTIONIST })
      .andWhere('r."tenantId" IS NULL')
      .getOne();
    if (!role) throw new Error('Seeded receptionist role not found');
    const user = await e2e.dataSource.getRepository(User).save(
      e2e.dataSource.getRepository(User).create({
        tenant: { id: ownerA.tenantId } as Tenant,
        email: `recep-loc-${SUITE}@example.test`,
        full_name: 'Receptionist',
        is_active: true,
      }),
    );
    await e2e.dataSource.getRepository(UserRole).save(
      e2e.dataSource.getRepository(UserRole).create({
        user: { id: user.id } as User,
        role: { id: role.id } as Role,
      }),
    );
    receptionistToken = await e2e.jwt.signAsync(
      { sub: user.id, tenantId: ownerA.tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );
  }, 60_000);

  afterAll(async () => {
    for (const o of [ownerA, ownerB, ownerC]) {
      if (!o) continue;
      await q(`DELETE FROM branches WHERE "tenantId" = $1`, [o.tenantId]);
      await cleanupTenant(e2e, o.tenantId);
    }
    await e2e?.app.close();
    await new Promise<void>((r) => stub?.close(() => r()));
  });

  const server = () => e2e.app.getHttpServer();
  const post = (token: string, body: object) =>
    request(server())
      .post(`${API}/branches`)
      .set(...authHeader(token))
      .send(body);
  const patch = (token: string, id: string, body: object) =>
    request(server())
      .patch(`${API}/branches/${id}`)
      .set(...authHeader(token))
      .send(body);
  const list = (token: string) =>
    request(server())
      .get(`${API}/branches`)
      .set(...authHeader(token));
  const get = (token: string, path: string) =>
    request(server())
      .get(`${API}${path}`)
      .set(...authHeader(token));
  const row = async (id: string) =>
    (
      await q(
        `SELECT latitude, longitude, district, postal_code, country_code, name FROM branches WHERE id = $1`,
        [id],
      )
    )[0];

  const POINT = {
    latitude: 24.7136,
    longitude: 46.6753,
    district: 'Al Olaya',
    postalCode: '12211',
    countryCode: 'SA',
  };

  describe('persistence and compatibility', () => {
    let branchId: string;

    it('creates a branch with a map point and structured address; returns numbers', async () => {
      const res = await post(ownerA.token, {
        name: `Olaya ${SUITE}`,
        city: 'Riyadh',
        ...POINT,
      });
      expect(res.status).toBe(201);
      branchId = res.body.data?.id ?? res.body.id;
      const b = res.body.data ?? res.body;
      expect(b.latitude).toBe(24.7136);
      expect(b.longitude).toBe(46.6753);
      expect(typeof b.latitude).toBe('number');
      expect(b).toMatchObject({
        district: 'Al Olaya',
        postal_code: '12211',
        country_code: 'SA',
      });

      const db = await row(branchId);
      expect(Number(db.latitude)).toBe(24.7136);
      expect(Number(db.longitude)).toBe(46.6753);
    });

    it('lists the point as numbers and normalises the country code to upper case', async () => {
      const res = await post(ownerA.token, {
        name: `Lower ${SUITE}`,
        latitude: 21.5433,
        longitude: 39.1728,
        countryCode: 'sa',
      });
      expect(res.status).toBe(201);
      const all = (await list(ownerA.token)).body;
      const rows: Array<Record<string, unknown>> = all.data ?? all;
      const mine = rows.find((r) => r.name === `Lower ${SUITE}`);
      expect(mine).toMatchObject({
        latitude: 21.5433,
        longitude: 39.1728,
        country_code: 'SA',
      });
    });

    it('a branch created WITHOUT a location (old behaviour) stores NULLs and works', async () => {
      const res = await post(ownerA.token, {
        name: `Plain ${SUITE}`,
        city: 'Riyadh',
      });
      expect(res.status).toBe(201);
      const b = res.body.data ?? res.body;
      expect(b.latitude).toBeNull();
      expect(b.longitude).toBeNull();
      expect(b.district).toBeNull();
    });

    it('a pre-existing branch row (inserted before any location existed) lists and renames fine', async () => {
      const id = randomUUID();
      await q(
        `INSERT INTO branches (id, name, timezone, is_active, "tenantId") VALUES ($1, $2, 'Asia/Riyadh', true, $3)`,
        [id, `Legacy ${SUITE}`, ownerA.tenantId],
      );
      const all = (await list(ownerA.token)).body;
      const rows: Array<Record<string, unknown>> = all.data ?? all;
      expect(rows.find((r) => r.id === id)).toMatchObject({
        latitude: null,
        longitude: null,
      });

      const res = await patch(ownerA.token, id, {
        name: `Legacy renamed ${SUITE}`,
      });
      expect(res.status).toBe(200);
      const db = await row(id);
      expect(db.name).toBe(`Legacy renamed ${SUITE}`);
      expect(db.latitude).toBeNull();
    });

    it('a rename alone keeps the saved location; a new point replaces it; explicit nulls clear it', async () => {
      let res = await patch(ownerA.token, branchId, {
        name: `Renamed ${SUITE}`,
      });
      expect(res.status).toBe(200);
      expect(Number((await row(branchId)).latitude)).toBe(24.7136);
      expect((await row(branchId)).district).toBe('Al Olaya');

      res = await patch(ownerA.token, branchId, {
        latitude: 21.5433,
        longitude: 39.1728,
        district: 'Al Hamra',
      });
      expect(res.status).toBe(200);
      const moved = await row(branchId);
      expect([
        Number(moved.latitude),
        Number(moved.longitude),
        moved.district,
      ]).toEqual([21.5433, 39.1728, 'Al Hamra']);
      expect(moved.postal_code).toBe('12211'); // untouched field kept

      res = await patch(ownerA.token, branchId, {
        latitude: null,
        longitude: null,
      });
      expect(res.status).toBe(200);
      const cleared = await row(branchId);
      expect(cleared.latitude).toBeNull();
      expect(cleared.longitude).toBeNull();
      expect(cleared.district).toBe('Al Hamra'); // text fields are independent of the pin
    });

    it('blank text clears district/postal code', async () => {
      const res = await patch(ownerA.token, branchId, {
        district: '  ',
        postalCode: '',
      });
      expect(res.status).toBe(200);
      const db = await row(branchId);
      expect(db.district).toBeNull();
      expect(db.postal_code).toBeNull();
    });
  });

  describe('validation', () => {
    it.each([
      ['latitude above 90', { latitude: 90.0001, longitude: 10 }],
      ['latitude below -90', { latitude: -91, longitude: 10 }],
      ['longitude above 180', { latitude: 10, longitude: 180.1 }],
      ['longitude below -180', { latitude: 10, longitude: -181 }],
      ['text latitude', { latitude: 'abc', longitude: 10 }],
      ['numeric string latitude', { latitude: '24.7', longitude: 10 }],
      ['empty-string latitude', { latitude: '', longitude: 10 }],
      ['more than 7 decimals', { latitude: 24.12345678, longitude: 10 }],
      ['latitude without longitude', { latitude: 24.7 }],
      ['longitude without latitude', { longitude: 46.7 }],
      ['half-null pair', { latitude: null, longitude: 46.7 }],
      ['3-letter country', { countryCode: 'SAU' }],
      ['over-long district', { district: 'x'.repeat(151) }],
      ['over-long postal code', { postalCode: 'y'.repeat(21) }],
      [
        'a tenantId smuggled in',
        {
          latitude: 1,
          longitude: 2,
          tenantId: '00000000-0000-4000-8000-000000000001',
        },
      ],
    ])('rejects %s with 400 and writes nothing', async (_label, body) => {
      const before = (
        await q(
          `SELECT count(*)::int AS n FROM branches WHERE "tenantId" = $1`,
          [ownerA.tenantId],
        )
      )[0].n;
      const res = await post(ownerA.token, { name: `Bad ${SUITE}`, ...body });
      expect(res.status).toBe(400);
      const after = (
        await q(
          `SELECT count(*)::int AS n FROM branches WHERE "tenantId" = $1`,
          [ownerA.tenantId],
        )
      )[0].n;
      expect(after).toBe(before);
    });

    it('update refuses to change only one half of the saved pair', async () => {
      const created = await post(ownerA.token, {
        name: `Pair ${SUITE}`,
        latitude: 10,
        longitude: 20,
      });
      const id = (created.body.data ?? created.body).id;
      const res = await patch(ownerA.token, id, { latitude: 11 });
      expect(res.status).toBe(400);
      const db = await row(id);
      expect([Number(db.latitude), Number(db.longitude)]).toEqual([10, 20]);
    });

    it('the DATABASE refuses bad coordinates even if the API were bypassed', async () => {
      const id = (await post(ownerA.token, { name: `Check ${SUITE}` })).body;
      const bid = (id.data ?? id).id;
      await expect(
        q(`UPDATE branches SET latitude = 95, longitude = 10 WHERE id = $1`, [
          bid,
        ]),
      ).rejects.toThrow(/CHK_branches_latitude_range/);
      await expect(
        q(`UPDATE branches SET latitude = 10, longitude = 181 WHERE id = $1`, [
          bid,
        ]),
      ).rejects.toThrow(/CHK_branches_longitude_range/);
      await expect(
        q(`UPDATE branches SET latitude = 10, longitude = NULL WHERE id = $1`, [
          bid,
        ]),
      ).rejects.toThrow(/CHK_branches_coordinates_paired/);
    });
  });

  describe('authorization and tenant isolation', () => {
    it('a receptionist cannot create or move a branch', async () => {
      const created = await post(ownerA.token, {
        name: `Guarded ${SUITE}`,
        latitude: 10,
        longitude: 20,
      });
      const id = (created.body.data ?? created.body).id;
      expect(
        (
          await post(receptionistToken, {
            name: 'X',
            latitude: 1,
            longitude: 2,
          })
        ).status,
      ).toBe(403);
      expect(
        (await patch(receptionistToken, id, { latitude: 1, longitude: 2 }))
          .status,
      ).toBe(403);
      const db = await row(id);
      expect([Number(db.latitude), Number(db.longitude)]).toEqual([10, 20]);
    });

    it('anonymous callers get 401', async () => {
      expect(
        (await request(server()).post(`${API}/branches`).send({ name: 'x' }))
          .status,
      ).toBe(401);
      expect(
        (
          await request(server()).get(
            `${API}/geocode/reverse?lat=1&lng=1&lang=en`,
          )
        ).status,
      ).toBe(401);
    });

    it("another clinic cannot read or change a clinic's branch or its location", async () => {
      const created = await post(ownerA.token, {
        name: `Private ${SUITE}`,
        latitude: 12.5,
        longitude: 34.5,
      });
      const id = (created.body.data ?? created.body).id;

      expect((await get(ownerB.token, `/branches/${id}`)).status).toBe(404);
      expect(
        (await patch(ownerB.token, id, { latitude: 1, longitude: 2 })).status,
      ).toBe(404);
      const db = await row(id);
      expect([Number(db.latitude), Number(db.longitude)]).toEqual([12.5, 34.5]);

      const bList = (await list(ownerB.token)).body;
      const rows: Array<{ id: string }> = bList.data ?? bList;
      expect(rows.some((r) => r.id === id)).toBe(false);
    });

    it("a branch always lands in the caller's own clinic, whatever the body says", async () => {
      const res = await post(ownerA.token, {
        name: `Mine ${SUITE}`,
        latitude: 1,
        longitude: 2,
      });
      const id = (res.body.data ?? res.body).id;
      const t = (
        await q(`SELECT "tenantId" FROM branches WHERE id = $1`, [id])
      )[0].tenantId;
      expect(t).toBe(ownerA.tenantId);
    });
  });

  describe('geocode proxy', () => {
    beforeEach(() => {
      stubMode = 'ok';
    });

    it('reverse: returns the normalised address and calls only the configured host with the key', async () => {
      stubHits.length = 0;
      const res = await get(
        ownerA.token,
        '/geocode/reverse?lat=24.7136&lng=46.6753&lang=ar',
      );
      expect(res.status).toBe(200);
      const body = res.body.data ?? res.body;
      expect(body.result).toEqual({
        latitude: 24.7136,
        longitude: 46.6753,
        formattedAddress:
          '7 King Fahd Road, Al Olaya, Riyadh 12211, Saudi Arabia',
        country: 'Saudi Arabia',
        countryCode: 'SA',
        city: 'Riyadh',
        district: 'Al Olaya',
        street: 'King Fahd Road',
        houseNumber: '7',
        postalCode: '12211',
      });
      expect(stubHits).toHaveLength(1);
      expect(stubHits[0]).toContain('/v1/geocode/reverse');
      expect(stubHits[0]).toContain('lang=ar');
      expect(stubHits[0]).toContain(`apiKey=${STUB_KEY}`);
      // No identity of ours is sent upstream.
      expect(stubHits[0]).not.toContain(ownerA.tenantId);
    });

    it('search: returns normalised matches and forwards the proximity bias', async () => {
      stubHits.length = 0;
      const res = await get(
        ownerA.token,
        '/geocode/search?q=olaya%20riyadh&lang=en&biasLat=24.7&biasLng=46.6',
      );
      expect(res.status).toBe(200);
      const body = res.body.data ?? res.body;
      expect(body.results).toHaveLength(1);
      expect(body.results[0]).toMatchObject({
        city: 'Riyadh',
        countryCode: 'SA',
      });
      expect(stubHits[0]).toContain('/v1/geocode/autocomplete');
      expect(decodeURIComponent(stubHits[0])).toContain(
        'bias=proximity:46.6,24.7',
      );
    });

    it.each([
      ['latitude out of range', '/geocode/reverse?lat=91&lng=10&lang=en'],
      ['longitude out of range', '/geocode/reverse?lat=10&lng=181&lang=en'],
      ['blank latitude', '/geocode/reverse?lat=&lng=10&lang=en'],
      ['non-numeric', '/geocode/reverse?lat=abc&lng=10&lang=en'],
      ['unsupported language', '/geocode/reverse?lat=10&lng=10&lang=fr'],
      ['query too short', '/geocode/search?q=ab&lang=en'],
      ['query too long', `/geocode/search?q=${'x'.repeat(201)}&lang=en`],
      ['a tenantId param', '/geocode/search?q=olaya&lang=en&tenantId=abc'],
    ])('rejects %s with 400 before calling the provider', async (_l, path) => {
      stubHits.length = 0;
      const res = await get(ownerA.token, path);
      expect(res.status).toBe(400);
      expect(stubHits).toHaveLength(0);
    });

    it('a receptionist (no branch permission) is refused', async () => {
      expect(
        (await get(receptionistToken, '/geocode/reverse?lat=10&lng=10&lang=en'))
          .status,
      ).toBe(403);
    });

    it('maps provider failures to a kind and never exposes the key', async () => {
      const cases: Array<[StubMode, number, string]> = [
        ['error', 503, 'unavailable'],
        ['garbage', 503, 'unavailable'],
        ['rate_limited', 429, 'rate_limited'],
      ];
      for (const [mode, status, kind] of cases) {
        stubMode = mode;
        const res = await get(
          ownerB.token,
          '/geocode/reverse?lat=10&lng=10&lang=en',
        );
        expect(res.status).toBe(status);
        expect(JSON.stringify(res.body)).not.toContain(STUB_KEY);
        expect(JSON.stringify(res.body)).toContain(kind);
      }
    });

    it('maps a provider that never answers to a timeout', async () => {
      stubMode = 'slow';
      const res = await get(
        ownerB.token,
        '/geocode/reverse?lat=11&lng=11&lang=en',
      );
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).toContain('timeout');
      expect(JSON.stringify(res.body)).not.toContain(STUB_KEY);
    }, 15_000);

    it('limits lookups per clinic, and one clinic exhausting its budget does not affect another', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 10; i++) {
        statuses.push(
          (await get(ownerC.token, '/geocode/reverse?lat=12&lng=12&lang=en'))
            .status,
        );
      }
      expect(statuses.filter((s) => s === 200).length).toBe(8);
      expect(statuses.filter((s) => s === 429).length).toBe(2);
      // Clinic A still has budget left.
      expect(
        (await get(ownerA.token, '/geocode/reverse?lat=13&lng=13&lang=en'))
          .status,
      ).toBe(200);
    });
  });
});
