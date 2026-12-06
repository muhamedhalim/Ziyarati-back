/**
 * Spec 022 Phase 9 (US8, T053–T056) against real PostgreSQL:
 *   - favourites: only an offered clinic can be added; one that stops being offered drops out of the
 *     list without the row being touched, and can still be removed;
 *   - preferences: a change writes the preferences row and one consent event (the MARKETING check
 *     constraint ties a clinic to marketing only), and the dispatcher's gate then sees it;
 *   - invoices: only the patient's own (SELF / DEPENDENT) issued invoices, never DRAFT or VOID,
 *     never another patient's;
 *   - account deletion: identifiers cleared, the number freed, links and sessions revoked, family
 *     members scrubbed, favourites and preferences removed, consent evidence kept — and the clinic's
 *     own patient record untouched.
 *
 * Runs only when DATABASE_URL points at a disposable server (it creates and drops its own
 * database); skipped otherwise, required in CI.
 */
import 'dotenv/config';
import { join } from 'node:path';

import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../src/common/errors';
import { Patient } from '../../src/entities/Patients/Patient';
import { PatientPreferenceGate } from '../../src/modules/notifications/patient-preference-gate.service';
import { AccountService } from '../../src/modules/patient-portal/account.service';
import { FavoritesService } from '../../src/modules/patient-portal/favorites.service';
import { PatientInvoicesService } from '../../src/modules/patient-portal/patient-invoices.service';
import {
  CONSENT_WORDING_VERSIONS,
  PreferencesService,
} from '../../src/modules/patient-portal/preferences.service';
import { PgFactory } from './support/pg-factory';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_PATIENT_ACCOUNT ??
  'ziyarati_inttest_patient_account';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource | null = null;
let factory: PgFactory;
let available = false;

const portalOn = {
  get: (k: string) => (k === 'PATIENT_PORTAL_ENABLED' ? 'true' : undefined),
};

beforeAll(async () => {
  if (!BASE) {
    if (process.env.CI) throw new Error('DATABASE_URL is required in CI');
    return;
  }
  try {
    const a = new Client({ connectionString: adminUrl });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await a.query(`CREATE DATABASE ${TEST_DB}`);
    await a.end();
    ds = new DataSource({
      type: 'postgres',
      url: testUrl,
      entities: [
        join(process.cwd(), 'src', 'entities', '**', '!(*.spec).{ts,js}'),
      ],
      migrations: [
        join(process.cwd(), 'src', 'migrations', '!(*.spec).{ts,js}'),
      ],
      synchronize: false,
      migrationsTransactionMode: 'each' as const,
    });
    await ds.initialize();
    await ds.runMigrations();
    factory = new PgFactory(ds);
    await factory.load();
    available = true;
  } catch (e) {
    if (process.env.CI) throw e;
    console.warn(
      'Patient account integration test skipped (no DB):',
      (e as Error).message,
    );
  }
}, 600_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  if (available) {
    const a = new Client({ connectionString: adminUrl });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await a.end();
  }
});

const it_ = (name: string, fn: () => Promise<void>) =>
  it(name, async () => {
    if (!available) return;
    await fn();
  });

const q = (sql: string, params: unknown[] = []) => ds!.query(sql, params);
const me = (id: string) => ({ id, sid: 's' });

async function patient(): Promise<{ id: string; phone: string }> {
  const phone = `+9665${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  const [row] = await q(
    `INSERT INTO patients (phone_e164, phone_verified_at, full_name, email) VALUES ($1, now(), 'Sara', $2) RETURNING id`,
    [phone, `${phone.slice(1)}@example.com`],
  );
  return { id: row.id as string, phone };
}

/** A clinic the marketplace offers: approved, active, public booking on. */
async function offeredClinic(w: ReturnType<PgFactory['world']>, slug: string) {
  const tenantId = await w.make('tenants');
  await q(
    `UPDATE tenants SET slug = $2, approval_status = 'APPROVED', is_active = true, deleted_at = NULL WHERE id = $1`,
    [tenantId, slug],
  );
  await q(
    `INSERT INTO tenant_settings (tenant_id, public_booking_enabled) VALUES ($1, true)
     ON CONFLICT (tenant_id) DO UPDATE SET public_booking_enabled = true`,
    [tenantId],
  );
  return tenantId;
}

async function selfLink(
  patientId: string,
  tenantId: string,
  customerId: string,
) {
  await q(
    `INSERT INTO patient_customer_links (patient_id, "tenantId", "customerId", relationship, link_source)
     VALUES ($1, $2, $3, 'SELF', 'OTP_PHONE_MATCH')`,
    [patientId, tenantId, customerId],
  );
}

describe('favourites (T053)', () => {
  it_(
    'only an offered clinic is added and listed; a hidden one can still be removed',
    async () => {
      const w = factory.world();
      const slug = `fav-${Date.now()}`;
      const tenantId = await offeredClinic(w, slug);
      const p = await patient();
      const svc = new FavoritesService(ds!, portalOn as never);

      const added = await svc.add(me(p.id), { type: 'CLINIC', slug });
      expect(added.clinics.map((c) => c.slug)).toEqual([slug]);
      // Idempotent.
      await svc.add(me(p.id), { type: 'CLINIC', slug });
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM patient_favorites WHERE patient_id = $1`,
        [p.id],
      );
      expect(n).toBe(1);

      // The clinic switches public booking off: it drops out of the list, the row stays.
      await q(
        `UPDATE tenant_settings SET public_booking_enabled = false WHERE tenant_id = $1`,
        [tenantId],
      );
      expect((await svc.list(me(p.id))).clinics).toEqual([]);
      await expect(
        svc.add(me(p.id), { type: 'CLINIC', slug }),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

      await svc.remove(me(p.id), { type: 'CLINIC', slug });
      const [{ left }] = await q(
        `SELECT count(*)::int AS left FROM patient_favorites WHERE patient_id = $1`,
        [p.id],
      );
      expect(left).toBe(0);
    },
  );
});

describe('preferences and consent (T054)', () => {
  it_(
    'records the change and its consent events; the dispatcher gate sees it',
    async () => {
      const w = factory.world();
      const slug = `pref-${Date.now()}`;
      const tenantId = await offeredClinic(w, slug);
      const customerId = await w.make('customers', { tenantId });
      const p = await patient();
      await selfLink(p.id, tenantId, customerId);
      const gate = new PatientPreferenceGate(ds!);
      expect(await gate.declinesReminders(tenantId, customerId)).toBe(false);

      const customers = {
        setMarketingConsentFromPortal: async (
          t: string,
          c: string,
          optedIn: boolean,
        ) => {
          await q(
            `UPDATE customers SET marketing_opt_in = $3 WHERE id = $2 AND "tenantId" = $1`,
            [t, c, optedIn],
          );
          return true;
        },
      };
      const svc = new PreferencesService(
        ds!,
        customers as never,
        portalOn as never,
      );
      const view = await svc.update(
        me(p.id),
        {
          appointmentReminders: false,
          marketing: [{ clinicSlug: slug, optedIn: true }],
        },
        CONSENT_WORDING_VERSIONS[0],
      );
      expect(view.appointmentReminders).toBe(false);
      expect(view.marketing).toEqual([
        {
          clinicSlug: slug,
          clinicName: expect.any(String),
          optedIn: true,
          stoppedByReply: false,
        },
      ]);

      const events = await q(
        `SELECT consent_type, "tenantId", granted, source, wording_version FROM patient_consent_events
        WHERE patient_id = $1 ORDER BY consent_type`,
        [p.id],
      );
      expect(events).toEqual([
        {
          consent_type: 'APPOINTMENT_REMINDERS',
          tenantId: null,
          granted: false,
          source: 'PORTAL',
          wording_version: CONSENT_WORDING_VERSIONS[0],
        },
        {
          consent_type: 'MARKETING',
          tenantId,
          granted: true,
          source: 'PORTAL',
          wording_version: CONSENT_WORDING_VERSIONS[0],
        },
      ]);
      expect(await gate.declinesReminders(tenantId, customerId)).toBe(true);

      // The schema itself refuses a marketing consent with no clinic.
      await expect(
        q(
          `INSERT INTO patient_consent_events (patient_id, consent_type, granted, source, wording_version)
         VALUES ($1, 'MARKETING', true, 'PORTAL', 'x')`,
          [p.id],
        ),
      ).rejects.toThrow(/CHK_patient_consent_events_tenant/);
    },
  );
});

describe('invoices (T055)', () => {
  it_('lists only the patient’s own issued invoices', async () => {
    const w = factory.world();
    const tenantId = await offeredClinic(w, `inv-${Date.now()}`);
    const mine = await w.make('customers', { tenantId });
    const someoneElse = await w.make('customers', { tenantId });
    const p = await patient();
    await selfLink(p.id, tenantId, mine);

    const invoice = (customerId: string, status: string, n: string) =>
      w.make('invoices', {
        tenantId,
        customerId,
        status,
        invoice_number: `INV-${n}-${Date.now()}`,
        total_amount: 150,
        currency: 'SAR',
      });
    const paid = await invoice(mine, 'PAID', '1');
    await invoice(mine, 'DRAFT', '2');
    await invoice(mine, 'VOID', '3');
    const foreign = await invoice(someoneElse, 'PAID', '4');

    const svc = new PatientInvoicesService(
      ds!,
      { getDocumentState: async () => ({ state: 'pending' }) } as never,
      {} as never,
      {} as never,
      portalOn as never,
    );
    const page = await svc.list(me(p.id), {});
    expect(page.items.map((i) => i.id)).toEqual([paid]);
    await expect(svc.document(me(p.id), foreign, 'a4')).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
    await expect(svc.document(me(p.id), paid, 'a4')).resolves.toEqual({
      status: 'RENDERING',
    });
  });
});

describe('account deletion (T056)', () => {
  it_('erases the account and leaves the clinic’s records alone', async () => {
    const w = factory.world();
    const slug = `del-${Date.now()}`;
    const tenantId = await offeredClinic(w, slug);
    const customerId = await w.make('customers', {
      tenantId,
      full_name: 'Sara Clinic Record',
    });
    const p = await patient();
    await selfLink(p.id, tenantId, customerId);
    await q(
      `INSERT INTO patient_dependents (patient_id, full_name, relationship, nationality_code)
       VALUES ($1, 'Lina', 'DAUGHTER', 'SA')`,
      [p.id],
    );
    await new FavoritesService(ds!, portalOn as never).add(me(p.id), {
      type: 'CLINIC',
      slug,
    });
    await new PreferencesService(ds!, {} as never, portalOn as never).update(
      me(p.id),
      { appointmentReminders: false },
      CONSENT_WORDING_VERSIONS[0],
    );

    const account = new AccountService(
      ds!.getRepository(Patient),
      { me: async () => ({}) } as never,
      portalOn as never,
    );
    await account.remove(me(p.id));

    const [acc] = await q(
      `SELECT phone_e164, email, full_name, status, is_active, deleted_at FROM patients WHERE id = $1`,
      [p.id],
    );
    expect(acc).toMatchObject({
      phone_e164: null,
      email: null,
      full_name: null,
      status: 'DEACTIVATED',
      is_active: false,
    });
    expect(acc.deleted_at).not.toBeNull();
    // The number is free for a new account.
    await q(`INSERT INTO patients (phone_e164) VALUES ($1)`, [p.phone]);

    const count = async (sql: string) => (await q(sql, [p.id]))[0].n as number;
    expect(
      await count(
        `SELECT count(*)::int AS n FROM patient_customer_links WHERE patient_id = $1 AND revoked_at IS NULL`,
      ),
    ).toBe(0);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM patient_favorites WHERE patient_id = $1`,
      ),
    ).toBe(0);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM patient_communication_preferences WHERE patient_id = $1`,
      ),
    ).toBe(0);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM patient_consent_events WHERE patient_id = $1`,
      ),
    ).toBe(1);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM patient_dependents WHERE patient_id = $1 AND (deleted_at IS NULL OR full_name <> 'Erased')`,
      ),
    ).toBe(0);

    const [clinicRecord] = await q(
      `SELECT full_name, deleted_at FROM customers WHERE id = $1`,
      [customerId],
    );
    expect(clinicRecord).toEqual({
      full_name: 'Sara Clinic Record',
      deleted_at: null,
    });
  });
});
