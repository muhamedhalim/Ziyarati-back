import { PatientInvoicesService } from './patient-invoices.service';

/**
 * Spec 022 (T055) — the patient's invoices: link-scoped (SELF / DEPENDENT only, never DRAFT or
 * VOID), keyset paging, a foreign or malformed id is a 404, documents come from the clinic's own
 * renderer (202 until ready, then a short-lived signed URL, audited).
 */
describe('PatientInvoicesService', () => {
  const ME = { id: 'pat-1', sid: 's' };
  const INV = '0d4f2a8e-3b1c-4c7d-9e2f-1a2b3c4d5e6f';

  const row = (over: Record<string, unknown> = {}) => ({
    id: INV,
    tenantId: 't-1',
    invoice_number: 'INV-0001',
    clinic_name: 'Noor Dental',
    clinic_slug: 'noor-dental',
    issued: new Date('2026-12-01T10:00:00Z'),
    total_amount: '150.00',
    currency: 'SAR',
    status: 'PAID',
    payment_status: 'PAID',
    balance_due: '0.00',
    appointment_id: null,
    relationship: 'SELF',
    dependent_id: null,
    dependent_name: null,
    ...over,
  });

  function build({
    enabled = true,
    rows = [row()] as unknown[],
    owned = [{ id: INV, tenantId: 't-1' }] as unknown[],
    state = { state: 'ready', documentKey: 't-1/invoices/doc.pdf' } as Record<
      string,
      unknown
    >,
  } = {}) {
    const dataSource = {
      query: jest.fn(async (sql: string) =>
        sql.includes('LIMIT 1') ? owned : rows,
      ),
    };
    const invoices = { getDocumentState: jest.fn().mockResolvedValue(state) };
    const storage = {
      getSignedDownloadUrl: jest.fn().mockResolvedValue('https://signed'),
    };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const config = { get: jest.fn(() => (enabled ? 'true' : undefined)) };
    const service = new PatientInvoicesService(
      dataSource as never,
      invoices as never,
      storage as never,
      audit as never,
      config as never,
    );
    return { service, dataSource, invoices, storage, audit };
  }

  it('is a 404 while the portal flag is off', async () => {
    await expect(
      build({ enabled: false }).service.list(ME, {}),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('lists through live SELF / DEPENDENT links, excluding DRAFT and VOID', async () => {
    const { service, dataSource } = build({
      rows: [
        row({
          relationship: 'DEPENDENT',
          dependent_id: 'dep-1',
          dependent_name: 'Lina',
        }),
      ],
    });
    const page = await service.list(ME, {});
    const [sql, params] = dataSource.query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain(`l."relationship" IN ('SELF', 'DEPENDENT')`);
    expect(sql).toContain(`NOT IN ('DRAFT', 'VOID')`);
    expect(sql).toContain(`l."revoked_at" IS NULL`);
    expect(sql).toContain(`i."created_at" >= l."created_at"`);
    expect(params).toEqual(['pat-1', 21]);
    expect(page.items[0]).toMatchObject({
      invoiceNumber: 'INV-0001',
      total: 150,
      forDependent: { id: 'dep-1', name: 'Lina' },
    });
    expect(page.nextCursor).toBeNull();
  });

  it('pages with an opaque cursor and refuses a forged one', async () => {
    const rows = Array.from({ length: 3 }, (_, i) =>
      row({ id: `0d4f2a8e-3b1c-4c7d-9e2f-1a2b3c4d5e6${i}` }),
    );
    const { service, dataSource } = build({ rows });
    const first = await service.list(ME, { limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    await service.list(ME, { cursor: first.nextCursor!, limit: 2 });
    const [, params] = dataSource.query.mock.calls[1] as unknown as [
      string,
      unknown[],
    ];
    expect(params[2]).toBe(rows[1].id);
    await expect(
      service.list(ME, { cursor: 'nonsense' }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it.each(['not-a-uuid', INV])(
    'a malformed or foreign id is a 404 (%s)',
    async (id) => {
      const { service, invoices } = build({ owned: [] });
      await expect(service.document(ME, id, 'a4')).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(invoices.getDocumentState).not.toHaveBeenCalled();
    },
  );

  it('answers RENDERING until the clinic renderer has the document', async () => {
    const { service, storage } = build({ state: { state: 'pending' } });
    await expect(service.document(ME, INV, 'receipt')).resolves.toEqual({
      status: 'RENDERING',
    });
    expect(storage.getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('then a short-lived signed URL from the link’s clinic, audited', async () => {
    const { service, invoices, storage, audit } = build();
    const answer = await service.document(ME, INV, 'a4');
    expect(invoices.getDocumentState).toHaveBeenCalledWith(
      't-1',
      INV,
      undefined,
      'a4',
    );
    expect(storage.getSignedDownloadUrl).toHaveBeenCalledWith(
      't-1/invoices/doc.pdf',
      't-1',
      300,
    );
    expect(audit.record).toHaveBeenCalledWith(
      'invoice.document_downloaded',
      't-1',
      INV,
    );
    expect(answer).toMatchObject({ status: 'READY', url: 'https://signed' });
  });
});
