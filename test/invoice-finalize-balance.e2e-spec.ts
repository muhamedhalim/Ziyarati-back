/**
 * Finalizing a hand-made invoice makes it a receivable: the stored
 * `balance_due` is what the patient owes from that moment, not only after the
 * first payment. Real app, real PostgreSQL.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

const API = '/api/v1';

describe('Finalizing a manual invoice — HTTP e2e', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;

  const http = () => request(e2e.app.getHttpServer());
  const post = (url: string, body: object = {}, key?: string) => {
    const r = http()
      .post(`${API}${url}`)
      .set(...authHeader(owner.token));
    if (key) r.set('Idempotency-Key', key);
    return r.send(body);
  };
  const get = (url: string) =>
    http()
      .get(`${API}${url}`)
      .set(...authHeader(owner.token));
  const data = (r: { body: any }) => r.body.data ?? r.body;

  const row = async (id: string) =>
    (
      await e2e.dataSource.query(
        `SELECT status, payment_status, total_amount::text, paid_amount::text,
                balance_due::text, paid_at
           FROM invoices WHERE id = $1`,
        [id],
      )
    )[0];

  const draft = async (unitPrice: number) =>
    data(
      await post('/invoices', {
        items: [{ description: 'Counter sale', quantity: 1, unitPrice }],
      }).expect(201),
    ).id as string;

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'fin-bal');
  }, 240_000);

  afterAll(async () => {
    await e2e.app.close();
  }, 30_000);

  it('a draft owes nothing; finalized it owes its total, everywhere it is read', async () => {
    const id = await draft(250.5);
    expect(await row(id)).toMatchObject({
      status: 'DRAFT',
      balance_due: '0.00',
    });

    await post(`/invoices/${id}/finalize`).expect(200);

    expect(await row(id)).toEqual({
      status: 'OPEN',
      payment_status: 'UNPAID',
      total_amount: '250.50',
      paid_amount: '0.00',
      balance_due: '250.50',
      paid_at: null,
    });
    // What the payment dialog reads to decide whether to offer a payment.
    expect(data(await get(`/invoices/${id}/detail`).expect(200))).toMatchObject(
      { balanceDue: 250.5, paymentStatus: 'UNPAID' },
    );
    const owing = (await get('/invoices?hasBalance=true&limit=100').expect(200))
      .body;
    expect(owing.data.map((i: any) => i.id)).toContain(id);
  });

  it('payments then reduce that balance to zero', async () => {
    const id = await draft(100);
    await post(`/invoices/${id}/finalize`).expect(200);

    await post(
      `/invoices/${id}/payments`,
      { method: 'card', amount: '40.00', cardType: 'mada' },
      randomUUID(),
    ).expect(200);
    expect(await row(id)).toMatchObject({
      payment_status: 'PARTIALLY_PAID',
      balance_due: '60.00',
    });

    await post(
      `/invoices/${id}/payments`,
      { method: 'card', amount: '60.00', cardType: 'mada' },
      randomUUID(),
    ).expect(200);
    expect(await row(id)).toMatchObject({
      status: 'PAID',
      balance_due: '0.00',
    });
  });

  it('an invoice for nothing stays OPEN and unpaid: nothing was collected', async () => {
    const id = await draft(0);
    await post(`/invoices/${id}/finalize`).expect(200);
    expect(await row(id)).toMatchObject({
      status: 'OPEN',
      payment_status: 'UNPAID',
      balance_due: '0.00',
      paid_at: null,
    });
  });
});
