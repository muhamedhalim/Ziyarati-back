import { PaymentLinkService } from './payment-link.service';
import { ErrorCode } from '../../common/errors';

/**
 * TST-03 — creating a link: the booking price is the server's, a foreign or
 * unpayable appointment is refused, and nothing is saved on any refusal.
 */
const T = 'tenant-1';

function build(appointment: Record<string, unknown> | null = { id: 'a1', total_amount: 200 }) {
  const links = {
    create: jest.fn((x: unknown) => x),
    save: jest.fn(async (x: Record<string, any>) => x),
  };
  const merchants = { assertChargeable: jest.fn().mockResolvedValue(undefined) };
  const appointments = { findOne: jest.fn().mockResolvedValue(appointment) };
  const dataSource = { getRepository: jest.fn().mockReturnValue(appointments) };
  const platformSettings = { getTyped: jest.fn().mockResolvedValue(24) };
  const service = new PaymentLinkService(
    links as never,
    {} as never,
    platformSettings as never,
    merchants as never,
    dataSource as never,
    {} as never,
  );
  return { service, links, merchants, appointments };
}

describe('PaymentLinkService.create (TST-03)', () => {
  it('refuses before touching anything when the clinic cannot take payments', async () => {
    const { service, merchants, links, appointments } = build();
    merchants.assertChargeable.mockRejectedValueOnce(
      Object.assign(new Error('no merchant'), { code: ErrorCode.FORBIDDEN }),
    );
    await expect(service.create(T, { appointmentId: 'a1' } as never)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(appointments.findOne).not.toHaveBeenCalled();
    expect(links.save).not.toHaveBeenCalled();
  });

  it('treats an appointment of another clinic as not found (tenant-scoped lookup)', async () => {
    const { service, links, appointments } = build(null);
    await expect(service.create(T, { appointmentId: 'foreign' } as never)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
    expect(appointments.findOne).toHaveBeenCalledWith({
      where: { id: 'foreign', tenant: { id: T } },
    });
    expect(links.save).not.toHaveBeenCalled();
  });

  it.each([0, null, undefined])('refuses a booking with no payable total (%s)', async (total) => {
    const { service, links } = build({ id: 'a1', total_amount: total });
    await expect(service.create(T, { appointmentId: 'a1' } as never)).rejects.toMatchObject({
      code: ErrorCode.UNPROCESSABLE_ENTITY,
    });
    expect(links.save).not.toHaveBeenCalled();
  });

  it('rejects a client amount that differs from the booking price, reporting both figures', async () => {
    const { service, links } = build();
    await expect(
      service.create(T, { appointmentId: 'a1', amount: 1 } as never),
    ).rejects.toMatchObject({
      code: ErrorCode.UNPROCESSABLE_ENTITY,
      publicContext: { expected: 200, provided: 1 },
    });
    expect(links.save).not.toHaveBeenCalled();
  });

  it('uses the SERVER booking price, accepting a matching client amount down to the cent', async () => {
    const { service, links } = build({ id: 'a1', total_amount: '99.90' });
    await service.create(T, { appointmentId: 'a1', amount: 99.9 } as never);
    const saved = links.save.mock.calls[0][0];
    expect(saved.amount).toBe(99.9);
    expect(saved.appointment).toEqual({ id: 'a1' });
    expect(saved.tenant).toEqual({ id: T });
    expect(saved.status).toBeDefined();
    expect(typeof saved.link_token).toBe('string');
  });

  it('an amount-only link carries the client amount and no appointment', async () => {
    const { service, links, appointments } = build();
    await service.create(T, { amount: 50 } as never);
    expect(appointments.findOne).not.toHaveBeenCalled();
    const saved = links.save.mock.calls[0][0];
    expect(saved.amount).toBe(50);
    expect(saved.appointment).toBeUndefined();
  });

  it('expires after the platform TTL by default and honours an explicit expiry', async () => {
    const { service, links } = build();
    const before = Date.now();
    await service.create(T, { amount: 10 } as never);
    const ttlExpiry = links.save.mock.calls[0][0].expires_at.getTime();
    expect(ttlExpiry - before).toBeGreaterThanOrEqual(24 * 3_600_000 - 1000);

    await service.create(T, { amount: 10, expiresAt: '2030-01-01T00:00:00.000Z' } as never);
    expect(links.save.mock.calls[1][0].expires_at.toISOString()).toBe('2030-01-01T00:00:00.000Z');
  });

  it('gives every link its own token', async () => {
    const { service, links } = build();
    await service.create(T, { amount: 10 } as never);
    await service.create(T, { amount: 10 } as never);
    expect(links.save.mock.calls[0][0].link_token).not.toBe(links.save.mock.calls[1][0].link_token);
  });
});
