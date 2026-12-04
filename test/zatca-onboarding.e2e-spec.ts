/**
 * Spec 021, phase 4 — onboarding a clinic: connected account, devices, one-time password.
 *
 * Real app, database and HTTP stack; Wafeq is the LOCAL SIMULATOR. Nothing here is Sandbox
 * verification.
 */
import request from 'supertest';
import { ConfigService } from '@nestjs/config';

import {
  authHeader,
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { WafeqSimulator } from './utils/wafeq-simulator';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { DeviceRecoveryService } from '../src/modules/zatca/onboarding/device-recovery.service';
import { ZatcaConfig } from '../src/modules/zatca/zatca.config';

const API = '/api/v1';
/** Long enough to be told apart from a fast answer, short enough to wait out twice. */
const TIMEOUT_MS = 1500;
const QUIET_MS = 2 * TIMEOUT_MS + 100;

describe('ZATCA onboarding (e2e, against the Wafeq simulator)', () => {
  const sim = new WafeqSimulator();
  let e2e: E2eApp;
  let vatSequence = 0;
  const output: string[] = [];
  const restore: Array<() => void> = [];

  beforeAll(async () => {
    await sim.start();
    const settings: Record<string, string> = {
      WAFEQ_ZATCA_MODE: 'simulation_and_production',
      NODE_ENV: 'production',
      WAFEQ_ZATCA_API_BASE: sim.baseUrl,
      WAFEQ_ZATCA_SIMULATION_API_KEY: sim.apiKey,
      // The simulator refuses the production environment, so this reaches nothing.
      WAFEQ_ZATCA_PRODUCTION_API_KEY: 'zatca_live_NotARealKey',
      WAFEQ_ZATCA_TIMEOUT_MS: String(TIMEOUT_MS),
      WAFEQ_ZATCA_REGISTER_TIMEOUT_MS: String(TIMEOUT_MS),
    };
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      stream.write = ((chunk: unknown, ...rest: unknown[]) => {
        output.push(String(chunk));
        return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write;
      restore.push(() => (stream.write = write));
    }
    e2e = await createE2eApp((builder) =>
      builder.overrideProvider(ZatcaConfig).useValue(
        new ZatcaConfig({
          get: (name: string) => settings[name],
        } as unknown as ConfigService),
      ),
    );
  }, 120_000);

  afterAll(async () => {
    restore.forEach((undo) => undo());
    await e2e?.app.close();
    await sim.stop();
  });

  const http = () => request(e2e.app.getHttpServer());
  const get = (who: { token: string }, path: string) =>
    http()
      .get(`${API}${path}`)
      .set(...authHeader(who.token));
  const post = (who: { token: string }, path: string, body: object = {}) =>
    http()
      .post(`${API}${path}`)
      .set(...authHeader(who.token))
      .send(body);
  const sql = <T = any>(query: string, params: unknown[] = []) =>
    e2e.dataSource.query(query, params) as Promise<T[]>;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const newVat = () =>
    `3${String(Date.now()).slice(-10)}${String(++vatSequence).padStart(3, '0')}3`;

  const profile = (vatNumber: string, extra: object = {}) => ({
    vatRegistered: true,
    vatNumber,
    vatEffectiveFrom: '2026-01-01',
    legalNameAr: 'شركة العيادة',
    crNumber: '1010010000',
    buildingNumber: '1234',
    street: 'King Fahd Road',
    district: 'Al Olaya',
    city: 'Riyadh',
    postalCode: '12345',
    businessCategory: 'Healthcare',
    ...extra,
  });

  async function saveProfile(owner: OwnerFixture, body: object) {
    await http()
      .put(`${API}/tenant-tax-profile`)
      .set(...authHeader(owner.token))
      .send(body)
      .expect(200);
  }

  const setStage = (owner: OwnerFixture, stage: string) =>
    sql(
      `UPDATE "tenant_tax_profiles" SET "zatca_stage" = $2 WHERE "tenantId" = $1`,
      [owner.tenantId, stage],
    );

  async function clinic(label: string, vat = newVat()) {
    const owner = await createOwnerFixture(e2e, label);
    await saveProfile(owner, profile(vat));
    await setStage(owner, 'SIMULATION');
    return { ...owner, vat };
  }

  async function connectedClinic(label: string) {
    const owner = await clinic(label);
    const res = await post(owner, '/zatca/connected-account').expect(200);
    expect(res.body.account.status).toBe('ACTIVE');
    return owner;
  }

  const branch = (owner: OwnerFixture, name: string) =>
    e2e.dataSource
      .getRepository(Branch)
      .save({ name, tenant: { id: owner.tenantId } as Tenant });

  const accountsAtProvider = (vat: string) =>
    [...sim.accounts.values()].filter((a) => a.tax_registration_number === vat);

  const otp = (value: string) => {
    sim.validOtps.add(value);
    return value;
  };

  describe('connected account', () => {
    it('needs the stage and a complete tax profile', async () => {
      const owner = await createOwnerFixture(e2e, 'zatca-gate');
      await saveProfile(owner, profile(newVat(), { businessCategory: '' }));
      const off = await post(owner, '/zatca/connected-account').expect(422);
      expect(JSON.stringify(off.body)).toContain('ZATCA_NOT_ENABLED');
      await setStage(owner, 'SIMULATION');
      const thin = await post(owner, '/zatca/connected-account').expect(422);
      expect(JSON.stringify(thin.body)).toContain('TAX_PROFILE_INCOMPLETE');
    });

    it('is created once, from the stored tax profile, and never shows the provider id', async () => {
      const owner = await clinic('zatca-create');
      const first = await post(owner, '/zatca/connected-account').expect(200);
      expect(first.body.account).toMatchObject({
        status: 'ACTIVE',
        vatNumber: owner.vat,
        matchesTaxProfile: true,
      });
      await post(owner, '/zatca/connected-account').expect(200);
      expect(accountsAtProvider(owner.vat)).toHaveLength(1);
      expect(accountsAtProvider(owner.vat)[0]).toMatchObject({
        name: 'شركة العيادة',
        city: 'Riyadh',
        business_category: 'Healthcare',
      });
      const status = await get(owner, '/zatca/status').expect(200);
      expect(JSON.stringify(status.body)).not.toContain('zacc_');
    });

    it('adopts the account when the create was answered by silence', async () => {
      const owner = await clinic('zatca-lost');
      sim.fail({
        match: /^POST \/zatca\/connected-accounts\/$/,
        when: 'after',
      });
      const lost = await post(owner, '/zatca/connected-account').expect(200);
      expect(lost.body.account).toMatchObject({
        status: 'CREATING',
        failureCode: 'OUTCOME_UNKNOWN',
      });
      const early = await post(owner, '/zatca/connected-account').expect(409);
      expect(JSON.stringify(early.body)).toContain('ZATCA_IN_PROGRESS');
      await wait(QUIET_MS);
      const again = await post(owner, '/zatca/connected-account').expect(200);
      expect(again.body.account.status).toBe('ACTIVE');
      expect(accountsAtProvider(owner.vat)).toHaveLength(1);
    });

    it('never adopts an account that belongs to another clinic', async () => {
      const first = await connectedClinic('zatca-victim');
      const second = await clinic('zatca-claimer', first.vat);
      const res = await post(second, '/zatca/connected-account').expect(200);
      expect(res.body.account).toMatchObject({
        status: 'NEEDS_REVIEW',
        failureCode: 'ACCOUNT_LINKED_ELSEWHERE',
      });
      expect(accountsAtProvider(first.vat)).toHaveLength(1);
      const refused = await post(second, '/zatca/devices/register', {
        otp: otp('314159'),
      }).expect(422);
      expect(JSON.stringify(refused.body)).toContain('ZATCA_ACCOUNT_REQUIRED');
    });
  });

  describe('devices', () => {
    it('records a refused one-time password as a short code and keeps it nowhere', async () => {
      const owner = await connectedClinic('zatca-otp');
      sim.expiredOtps.add('827364');
      output.length = 0;
      const invalid = await post(owner, '/zatca/devices/register', {
        otp: '738291',
      }).expect(201);
      expect(invalid.body).toMatchObject({
        status: 'FAILED',
        failureCode: 'invalid_otp',
      });
      const expired = await post(owner, '/zatca/devices/register', {
        otp: '827364',
      }).expect(201);
      expect(expired.body.failureCode).toBe('expired_otp');
      sim.fail({
        match: /devices\/register/,
        when: 'before',
        status: 402,
        body: { detail: 'Payment required for 564738' },
      });
      const unpaid = await post(owner, '/zatca/devices/register', {
        otp: '564738',
      }).expect(201);
      expect(unpaid.body.failureCode).toBe('PAYMENT_REQUIRED');
      const ok = await post(owner, '/zatca/devices/register', {
        otp: otp('192837'),
      }).expect(201);
      expect(ok.body.status).toBe('ACTIVE');
      const malformed = await post(owner, '/zatca/devices/register', {
        otp: '4829x1',
      }).expect(400);

      const stored = await sql<{ row: string }>(
        `SELECT row_to_json(d)::text AS row FROM "zatca_devices" d WHERE d."tenantId" = $1
         UNION ALL SELECT row_to_json(a)::text FROM "audit_logs" a WHERE a."tenantId" = $1`,
        [owner.tenantId],
      );
      const everything = [
        ...stored.map((r) => r.row),
        ...output,
        JSON.stringify([invalid.body, expired.body, unpaid.body, ok.body]),
        JSON.stringify(malformed.body),
      ].join('\n');
      for (const secret of ['738291', '827364', '564738', '192837', '4829x1']) {
        expect(everything).not.toContain(secret);
      }
      // The provider id is stored, but never leaves: not in an answer, not in a log line.
      expect(JSON.stringify(ok.body) + output.join('')).not.toContain('zdev_');
    });

    it('holds one live device per slot, with an ASCII branch label', async () => {
      const owner = await connectedClinic('zatca-slots');
      const arabic = await branch(owner, 'فرع العليا');
      const [a, b] = await Promise.all(
        [otp('111222'), otp('333444')].map((value) =>
          post(owner, '/zatca/devices/register', { otp: value }),
        ),
      );
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      const mine = await post(owner, '/zatca/devices/register', {
        branchId: arabic.id,
        otp: otp('555666'),
      }).expect(201);
      expect(mine.body).toMatchObject({
        status: 'ACTIVE',
        branchName: 'فرع العليا',
      });
      expect(mine.body.commonName).toMatch(
        /^ZT-[0-9a-f]{8}-[0-9a-f]{8}-S-0001$/,
      );
      const sent = sim.requests.filter((r) => /register/.test(r.path)).pop()!;
      expect(sent.headers['x-zatca-branch']).toBe(
        `BR-${arabic.id.slice(0, 8)}`,
      );
      const [account] = await sql(
        `SELECT "reporting_started_at" FROM "zatca_connected_accounts" WHERE "tenantId" = $1`,
        [owner.tenantId],
      );
      // This deployment runs as production: it never files real invoices to simulation.
      expect(account.reporting_started_at).toBeNull();
    });

    it('finds a registration whose answer was lost, matching the name exactly', async () => {
      const owner = await connectedClinic('zatca-recover');
      sim.fail({ match: /devices\/register/, when: 'after' });
      const lost = await post(owner, '/zatca/devices/register', {
        otp: otp('246810'),
      }).expect(201);
      expect(lost.body.status).toBe('UNKNOWN');
      const id = lost.body.id as string;
      const real = [...sim.devices.values()].find(
        (d) => d.common_name === lost.body.commonName,
      )!;
      // A name that CONTAINS ours, listed first: the provider's search returns it too.
      sim.devices.delete(real.id);
      sim.devices.set('zdev_decoy', {
        ...real,
        id: 'zdev_decoy',
        common_name: `${real.common_name}0`,
        status: 'revoked',
      });
      sim.devices.set(real.id, real);
      const found = await post(owner, `/zatca/devices/${id}/refresh`).expect(
        200,
      );
      expect(found.body.status).toBe('ACTIVE');
      const [row] = await sql(
        `SELECT "wafeq_device_id" FROM "zatca_devices" WHERE "id" = $1`,
        [id],
      );
      expect(row.wafeq_device_id).toBe(real.id);
    });

    it('gives up on a registration the provider never saw, only after the quiet period', async () => {
      const owner = await connectedClinic('zatca-never');
      sim.fail({ match: /devices\/register/, when: 'before' });
      const lost = await post(owner, '/zatca/devices/register', {
        otp: otp('135791'),
      }).expect(201);
      const path = `/zatca/devices/${lost.body.id}/refresh`;
      const early = await post(owner, path).expect(200);
      expect(early.body.status).toBe('UNKNOWN');
      await wait(QUIET_MS);
      const late = await post(owner, path).expect(200);
      expect(late.body).toMatchObject({
        status: 'FAILED',
        failureCode: 'NOT_AT_PROVIDER',
      });
    });

    it('renews, revokes for good, and registers a replacement under a new name', async () => {
      const owner = await connectedClinic('zatca-revoke');
      const first = await post(owner, '/zatca/devices/register', {
        otp: otp('112233'),
      }).expect(201);
      const id = first.body.id as string;
      const renewed = await post(owner, `/zatca/devices/${id}/renew`, {
        otp: otp('445566'),
      }).expect(200);
      expect(renewed.body.renewedAt).not.toBeNull();

      // The VAT number cannot move while a device lives under the old account.
      await saveProfile(owner, profile(newVat()));
      const moved = await post(owner, '/zatca/connected-account').expect(409);
      expect(JSON.stringify(moved.body)).toContain(
        'ZATCA_REVOKE_DEVICES_FIRST',
      );

      await post(owner, `/zatca/devices/${id}/revoke`, {}).expect(400);
      const gone = await post(owner, `/zatca/devices/${id}/revoke`, {
        reason: 'Replaced terminal',
      }).expect(200);
      expect(gone.body.status).toBe('REVOKED');

      await post(owner, '/zatca/connected-account').expect(200);
      const next = await post(owner, '/zatca/devices/register', {
        otp: otp('778899'),
      }).expect(201);
      expect(next.body.status).toBe('ACTIVE');
      expect(next.body.commonName).toMatch(/-S-0002$/);
    });

    it('keeps a device when the provider will not revoke it', async () => {
      const owner = await connectedClinic('zatca-stuck');
      const device = await post(owner, '/zatca/devices/register', {
        otp: otp('990011'),
      }).expect(201);
      sim.fail({ match: /revoke/, when: 'before', status: 500 });
      await post(owner, `/zatca/devices/${device.body.id}/revoke`, {
        reason: 'Lost terminal',
      }).expect(422);
      const list = await get(owner, '/zatca/devices').expect(200);
      expect(list.body[0].status).toBe('ACTIVE');
    });

    it('holds a production VAT number to one clinic', async () => {
      const vat = newVat();
      const rows = async (label: string, status: string) => {
        const owner = await clinic(label, vat);
        const [account] = await sql(
          `INSERT INTO "zatca_connected_accounts" ("tenantId", "environment", "status", "vat_number", "wafeq_account_id")
           VALUES ($1, 'production', 'ACTIVE', $2, $3) RETURNING "id"`,
          [owner.tenantId, vat, `zacc_${label}_${vat}`],
        );
        const [device] = await sql(
          `INSERT INTO "zatca_devices" ("tenantId", "connected_account_id", "environment", "common_name", "status", "wafeq_device_id")
           VALUES ($1, $2, 'production', $3::varchar, $4::varchar, CASE WHEN $4::varchar = 'ACTIVE' THEN $3::varchar END) RETURNING *`,
          [owner.tenantId, account.id, `CN-${label}-${vat}`, status],
        );
        return { owner, device };
      };
      await rows('zatca-prod-a', 'ACTIVE');
      const b = await rows('zatca-prod-b', 'REGISTERING');
      await e2e.app
        .get(DeviceRecoveryService)
        .activate(b.device, 'zdev_second');
      const [row] = await sql(
        `SELECT "status", "failure_code" FROM "zatca_devices" WHERE "id" = $1`,
        [b.device.id],
      );
      expect(row).toEqual({ status: 'FAILED', failure_code: 'VAT_IN_USE' });
      // And the clinic cannot quietly change the VAT number of a production account.
      const res = await http()
        .put(`${API}/tenant-tax-profile`)
        .set(...authHeader(b.owner.token))
        .send(profile(newVat()))
        .expect(409);
      expect(JSON.stringify(res.body)).toContain('ZATCA_VAT_CHANGED');
    });
  });

  describe('isolation and permissions', () => {
    it("treats another clinic's device and branch as not found", async () => {
      const owner = await connectedClinic('zatca-mine');
      const other = await connectedClinic('zatca-theirs');
      const device = await post(owner, '/zatca/devices/register', {
        otp: otp('121212'),
      }).expect(201);
      const id = device.body.id as string;
      await post(other, `/zatca/devices/${id}/refresh`).expect(404);
      await post(other, `/zatca/devices/${id}/renew`, {
        otp: otp('343434'),
      }).expect(404);
      await post(other, `/zatca/devices/${id}/revoke`, {
        reason: 'not mine',
      }).expect(404);
      const theirs = await branch(owner, 'Mine only');
      await post(other, '/zatca/devices/register', {
        branchId: theirs.id,
        otp: otp('565656'),
      }).expect(404);
      const list = await get(other, '/zatca/devices').expect(200);
      expect(list.body).toEqual([]);
    });

    it('lets a manager read, and a receptionist neither read nor change', async () => {
      const owner = await clinic('zatca-roles');
      const staff = async (role: string) => {
        const user = await e2e.dataSource.getRepository(User).save({
          tenant: { id: owner.tenantId } as Tenant,
          email: `${role}-${owner.tenantId}@example.test`,
          full_name: role,
          is_active: true,
        });
        await grantSystemRole(e2e, user.id, role);
        return {
          token: await e2e.jwt.signAsync(
            { sub: user.id, tenantId: owner.tenantId, type: 'access' },
            {
              secret: e2e.config.get<string>(
                'JWT_ACCESS_SECRET',
                'dev-access-secret',
              ),
              expiresIn: '15m',
            },
          ),
        };
      };
      const manager = await staff('manager');
      await get(manager, '/zatca/status').expect(200);
      await post(manager, '/zatca/connected-account').expect(403);
      await post(manager, '/zatca/devices/register', { otp: '123123' }).expect(
        403,
      );
      const receptionist = await staff('receptionist');
      await get(receptionist, '/zatca/status').expect(403);
      await get(receptionist, '/zatca/devices').expect(403);
    });
  });
});
