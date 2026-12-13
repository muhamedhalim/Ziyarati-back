import {
  WHATSAPP_SERVICE_WINDOW_HOURS,
  WhatsappServiceWindowService,
} from './whatsapp-service-window.service';

describe('WhatsappServiceWindowService', () => {
  let query: jest.Mock;
  let service: WhatsappServiceWindowService;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue([{ open: true }]);
    service = new WhatsappServiceWindowService({ query } as never);
  });

  it('is CLOSED for a recipient with no customer (staff, unknown number) — no query', async () => {
    await expect(service.isOpen('t1', 'acc-1', undefined)).resolves.toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  it("asks for an inbound CUSTOMER message on THIS tenant's thread for THIS number within 24 h", async () => {
    await expect(service.isOpen('t1', 'acc-1', 'cus-1')).resolves.toBe(true);
    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual([
      't1',
      'acc-1',
      'cus-1',
      WHATSAPP_SERVICE_WINDOW_HOURS,
    ]);
    expect(WHATSAPP_SERVICE_WINDOW_HOURS).toBe(24);
    expect(sql).toContain(`m."tenantId" = $1`);
    expect(sql).toContain(`c."tenantId" = $1`);
    expect(sql).toContain(`c."whatsappAccountId" = $2`);
    expect(sql).toContain(`c."customerId" = $3`);
    expect(sql).toContain(`m."sender_type" = 'CUSTOMER'`);
  });

  it('is CLOSED when no such message exists', async () => {
    query.mockResolvedValueOnce([{ open: false }]);
    await expect(service.isOpen('t1', 'acc-1', 'cus-1')).resolves.toBe(false);
  });
});
