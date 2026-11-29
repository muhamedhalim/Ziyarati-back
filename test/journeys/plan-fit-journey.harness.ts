/**
 * NOT a test. The backend the plan-fit browser journey drives
 * (`ziyarati-front/e2e/plan-fit`): the real app on a throwaway Postgres and
 * Redis, with only Tap's network stubbed.
 *
 *   npx jest --config ./test/jest-journey-harness.json --forceExit
 *
 * It takes the same DB_* / ZT_E2E_REDIS_URL overrides as the e2e suite and runs
 * until POST /stop. Never point it at a database that holds anything: it flips
 * the platform billing mode to PAID.
 *
 *   :3101            the API (BACKEND_ORIGIN for the frontend)
 *   :3102/ready      control: up
 *   :3102/clinic     control: a clinic over the Start plan, by `scenario`
 *   :3102/capture    control: the payment provider reports a charge as paid,
 *                    optionally after the clinic outgrew its plan (held payment)
 *
 * S3 is faked in memory, and the storage purge the worker would do runs here.
 */
import '../utils/tap-e2e-env.setup';
import '../utils/tap-e2e-recurring.setup';
import { TEST_META_ENV } from '../utils/whatsapp-meta-env-configured.setup';
void TEST_META_ENV;
import './journey-env.setup';

import { createServer, type IncomingMessage } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { S3Client } from '@aws-sdk/client-s3';

import {
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
} from '../utils/whatsapp-e2e-app';
import {
  setPaidMode,
  resetBillingMode,
} from '../utils/subscription-e2e-fixtures';
import { ensureAddonPackage } from '../utils/addon-packages';
import { installInMemoryS3 } from '../utils/in-memory-s3';
import { TapSandbox, settle } from '../utils/tap-e2e';
import { TapApiClient } from '../../src/modules/payments/providers/tap/tap-api.client';
import { AccessControlService } from '../../src/modules/subscription-billing/access-control.service';
import { StorageService } from '../../src/modules/storage/storage.service';
import { StorageLedgerService } from '../../src/modules/storage/storage-ledger.service';
import { SubscriptionPlan } from '../../src/entities/SaaS-Core/SubscriptionPlan';
import { ResourcePriceCatalog } from '../../src/entities/ResourcePricing/ResourcePriceCatalog';
import { BillingCycle } from '../../src/entities/enums';

const API_PORT = Number(process.env.ZT_JOURNEY_API_PORT ?? 3101);
const CONTROL_PORT = Number(process.env.ZT_JOURNEY_CONTROL_PORT ?? 3102);
/** A password for accounts that exist only in the throwaway database. */
const PASSWORD = 'Journey-Only-Passw0rd!';

const tap = new TapSandbox();

async function setUpCatalogue(e2e: E2eApp) {
  const plans = e2e.dataSource.getRepository(SubscriptionPlan);
  await plans.update({ is_active: true }, { is_active: false });
  const plan = (
    name: string,
    price: string,
    limits: Partial<SubscriptionPlan>,
  ) =>
    plans.save(
      plans.create({
        name: `${name} ${randomUUID().slice(0, 4)}`,
        price,
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
        ...limits,
      }),
    );
  // One of each, so every scenario below is over exactly one of these.
  const start = await plan('Journey Start', '100.00', {
    max_branches: 1,
    max_customers: 1,
    max_knowledge_base_files: 1,
    max_whatsapp_numbers: 1,
    max_storage_bytes: '1000000',
  });
  const pro = await plan('Journey Pro', '300.00', { max_branches: 5 });

  const catalog = e2e.dataSource.getRepository(ResourcePriceCatalog);
  const item = await catalog.findOneOrFail({ where: { item_key: 'branches' } });
  item.unit_price_minor = '5000';
  item.is_active = true;
  await catalog.save(item);
  await ensureAddonPackage(e2e.dataSource, 'branches', 1, 5000);
  return { start, pro };
}

type Scenario =
  | 'branches'
  | 'patients'
  | 'files'
  | 'knowledge'
  | 'whatsapp'
  | 'held';

/**
 * A clinic over the Start plan on one resource. The trial is over, except for
 * `held`, which still fits and is in its trial.
 */
async function createClinic(e2e: E2eApp, label: string, scenario: Scenario) {
  const db = e2e.dataSource;
  const one = async (sql: string, params: unknown[]): Promise<string> =>
    (await db.query(sql, params))[0].id;
  const clinic = await createOwnerFixture(e2e, `journey-${label}`);
  const suffix = randomUUID().slice(0, 8);
  const email = `journey-${label}-${suffix}@example.test`;
  await db.query(
    `UPDATE users SET email = $1, password_hash = $2 WHERE id = $3`,
    [email, await bcrypt.hash(PASSWORD, 4), clinic.userId],
  );

  const branch = (name: string) => addBranch(e2e, clinic.tenantId, name);
  await branch('Main branch');
  const patient = (name: string) =>
    one(
      `INSERT INTO customers (phone, full_name, "tenantId") VALUES ($1, $2, $3) RETURNING id`,
      [`+9665${Math.floor(1e7 + Math.random() * 9e7)}`, name, clinic.tenantId],
    );

  if (scenario === 'branches') {
    const second = await branch('Second branch');
    const account = await one(
      `INSERT INTO users (email, full_name, is_active, "tenantId")
       VALUES ($1, 'Nora Nurse', true, $2) RETURNING id`,
      [`nurse-${suffix}@example.test`, clinic.tenantId],
    );
    await db.query(
      `INSERT INTO staff_profiles (user_id, "tenantId", public_slug) VALUES ($1, $2, $3)`,
      [account, clinic.tenantId, `journey-${suffix}`],
    );
    await db.query(
      `INSERT INTO branch_users ("tenantId", "branchId", "userId", is_primary)
       VALUES ($1, $2, $3, true)`,
      [clinic.tenantId, second, account],
    );
    await db.query(
      `INSERT INTO appointments ("tenantId", "branchId", "customerId", start_at, end_at, status)
       VALUES ($1, $2, $3, now() + interval '2 days', now() + interval '2 days 30 minutes', 'CONFIRMED')`,
      [clinic.tenantId, second, await patient('Booked Patient')],
    );
  }
  if (scenario === 'patients') {
    for (const name of ['Amal One', 'Basma Two', 'Camilia Three'])
      await patient(name);
  }
  if (scenario === 'files') {
    const owner = await patient('Files Patient');
    const ledger = e2e.app.get(StorageLedgerService);
    for (const name of ['scan-one.pdf', 'scan-two.pdf']) {
      const key = `${clinic.tenantId}/patients/${randomUUID()}.pdf`;
      await ledger.reserve({
        tenantId: clinic.tenantId,
        key,
        size: 800_000,
        quota: 'exempt',
      });
      await ledger.confirm(key);
      await db.query(
        `INSERT INTO customer_files (file_name, file_url, storage_key, "customerId", "tenantId")
         VALUES ($1, $2, $3, $4, $5)`,
        [name, key, key, owner, clinic.tenantId],
      );
    }
  }
  if (scenario === 'knowledge') {
    for (const topic of ['Opening hours', 'Parking', 'Insurance partners']) {
      await db.query(
        `INSERT INTO ai_knowledge_bases (content, content_hash, "tenantId") VALUES ($1, md5($1), $2)`,
        [`${topic}: details for patients`, clinic.tenantId],
      );
    }
  }
  if (scenario === 'whatsapp') {
    for (const n of [1, 2]) {
      await db.query(
        `INSERT INTO whatsapp_accounts
           ("tenantId", phone_number_id, waba_id, display_phone_number, verified_name, connection_status)
         VALUES ($1, $2, $3, $4, $5, 'CONNECTED')`,
        [
          clinic.tenantId,
          `phone-${suffix}-${n}`,
          `waba-${suffix}`,
          `+966 50 000 000${n}`,
          `Journey Line ${n}`,
        ],
      );
    }
  }

  await setTrial(
    e2e,
    clinic.tenantId,
    scenario === 'held' ? 'running' : 'ended',
  );
  return { email, password: PASSWORD, tenantId: clinic.tenantId };
}

async function addBranch(
  e2e: E2eApp,
  tenantId: string,
  name: string,
): Promise<string> {
  const rows = await e2e.dataSource.query(
    `INSERT INTO branches (name, "tenantId") VALUES ($1, $2) RETURNING id`,
    [name, tenantId],
  );
  return rows[0].id;
}

async function setTrial(
  e2e: E2eApp,
  tenantId: string,
  state: 'running' | 'ended',
) {
  const [from, to] =
    state === 'running'
      ? ["- interval '3 days'", "+ interval '11 days'"]
      : ["- interval '15 days'", "- interval '1 day'"];
  await e2e.dataSource.query(
    `UPDATE tenants SET trial_started_at = now() ${from}, trial_ends_at = now() ${to} WHERE id = $1`,
    [tenantId],
  );
  e2e.app.get(AccessControlService).invalidate(tenantId);
}

/** In-memory objects behind a real client, so download links can still be signed. */
function fakeObjectStorage(e2e: E2eApp) {
  installInMemoryS3(e2e.app);
  const storage = e2e.app.get(StorageService) as unknown as {
    client: { send: (command: object) => Promise<unknown> };
  };
  const fake = storage.client;
  const real = new S3Client({
    region: 'eu-central-1',
    credentials: { accessKeyId: 'journey', secretAccessKey: 'journey' },
  });
  real.send = ((command: { constructor: { name: string } }) =>
    command.constructor.name === 'GetObjectTaggingCommand'
      ? Promise.resolve({ TagSet: [] })
      : fake.send(command)) as typeof real.send;
  (storage as { client: unknown }).client = real;
}

/** What the worker does with the purge a file deletion queues. */
function runStoragePurges(e2e: E2eApp): () => void {
  const done = new Set<string>();
  const storage = e2e.app.get(StorageService);
  const timer = setInterval(() => {
    void (async () => {
      const jobs: Array<{
        id: string;
        payload: { tenantId: string; key: string };
      }> = await e2e.dataSource.query(
        `SELECT id, payload FROM outbox_jobs WHERE job_name = 'storage.purgeObject'`,
      );
      for (const job of jobs.filter((j) => !done.has(j.id))) {
        done.add(job.id);
        await storage.purgeObject(job.payload.key, job.payload.tenantId);
      }
    })().catch((error: Error) =>
      process.stderr.write(`purge failed: ${error.message}\n`),
    );
  }, 500);
  return () => clearInterval(timer);
}

const readJson = async (
  req: IncomingMessage,
): Promise<Record<string, string>> => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
};

it('serves the plan-fit browser journey until stopped', async () => {
  const e2e = await createE2eApp((b) =>
    b.overrideProvider(TapApiClient).useValue(tap.asClient()),
  );
  await setPaidMode(e2e);
  fakeObjectStorage(e2e);
  const stopPurges = runStoragePurges(e2e);
  const { start, pro } = await setUpCatalogue(e2e);

  // The app listens on an ephemeral port; the journey needs a fixed one.
  const appPort = (e2e.app.getHttpServer().address() as { port: number }).port;
  const forward = createTcpServer((socket) => {
    const upstream = connect(appPort, '127.0.0.1');
    socket.pipe(upstream).pipe(socket);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
  });

  let stop: () => void = () => {};
  const stopped = new Promise<void>((resolve) => (stop = resolve));

  const control = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    void (async () => {
      if (req.url === '/ready') return reply(200, { ready: true });
      const body = await readJson(req);
      if (req.url === '/clinic') {
        return reply(200, {
          ...(await createClinic(
            e2e,
            body.label ?? 'clinic',
            (body.scenario as Scenario) ?? 'branches',
          )),
          plans: {
            start: { id: start.id, name: start.name },
            pro: { id: pro.id, name: pro.name },
          },
        });
      }
      if (req.url === '/capture') {
        const charge = tap.capture(body.chargeId);
        // Where the app told the provider to send the browser back to.
        const request = tap.createCharge.mock.calls.find(
          ([sent]) =>
            sent.reference?.transaction === charge.reference.transaction,
        )?.[0];
        const returnUrl = new URL(request!.redirect.url);
        returnUrl.pathname = `/en${returnUrl.pathname}`;
        returnUrl.searchParams.set('tap_id', body.chargeId);
        // Usage grows between the checkout and the capture.
        if (body.outgrowTenantId)
          await addBranch(e2e, body.outgrowTenantId, 'Second branch');
        const delivered = await tap.deliver(e2e.app, charge);
        await settle();
        if (body.outgrowTenantId)
          await setTrial(e2e, body.outgrowTenantId, 'ended');
        return reply(200, {
          webhook: delivered.status,
          returnUrl: returnUrl.toString(),
        });
      }
      if (req.url === '/stop') {
        reply(200, {});
        return stop();
      }
      reply(404, {});
    })().catch((error: Error) => reply(500, { message: error.message }));
  });

  await new Promise<void>((resolve) =>
    forward.listen(API_PORT, '127.0.0.1', resolve),
  );
  await new Promise<void>((resolve) =>
    control.listen(CONTROL_PORT, '127.0.0.1', resolve),
  );
  process.stdout.write(
    `journey harness ready on ${API_PORT} / ${CONTROL_PORT}\n`,
  );

  await stopped;
  stopPurges();
  forward.close();
  control.close();
  await resetBillingMode(e2e);
  await e2e.app.close();
}, 3_600_000);
