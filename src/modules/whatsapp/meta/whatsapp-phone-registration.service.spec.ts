import { Logger } from '@nestjs/common';

import { WhatsappPhoneRegistrationService } from './whatsapp-phone-registration.service';
import { AppError, ErrorCode } from '../../../common/errors';

const TENANT = 't1';
const ACCOUNT = {
  id: 'acc-1',
  phone_number_id: 'pid-1',
  registration_error: null as string | null,
};

const metaError = (metaCode: number) =>
  new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
    message: 'Meta rejected the request',
    internalContext: { metaCode },
  });

describe('WhatsappPhoneRegistrationService', () => {
  /** The live row, including the `select: false` column. */
  let row: Record<string, unknown>;
  let removedRow: { registration_pin: string } | null;
  let accounts: { findOne: jest.Mock; update: jest.Mock };
  let graph: {
    getPhoneRegistrationStatus: jest.Mock;
    registerPhoneNumber: jest.Mock;
  };
  let service: WhatsappPhoneRegistrationService;
  const logged: string[] = [];

  beforeEach(() => {
    row = {
      ...ACCOUNT,
      registration_pin: null,
      connection_status: 'CONNECTED',
      onboarding_type: 'STANDARD',
      access_token: 'enc(token)',
    };
    removedRow = null;
    accounts = {
      findOne: jest.fn(async (opts: { withDeleted?: boolean }) =>
        opts.withDeleted ? removedRow : { ...row },
      ),
      update: jest.fn(async (criteria: unknown, patch: object) => {
        // The conditional claim only writes when no PIN is stored yet.
        if (typeof criteria === 'object' && row.registration_pin) return;
        Object.assign(row, patch);
      }),
    };
    graph = {
      getPhoneRegistrationStatus: jest.fn().mockResolvedValue({
        status: 'PENDING',
        platformType: 'NOT_APPLICABLE',
        isOnBizApp: false,
      }),
      registerPhoneNumber: jest.fn().mockResolvedValue(undefined),
    };
    const encryption = {
      encrypt: (v: string) => `enc(${v})`,
      decrypt: (v: string) => v.replace(/^enc\((.*)\)$/, '$1'),
    };
    logged.length = 0;
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: unknown) => void logged.push(String(m)));
    }
    service = new WhatsappPhoneRegistrationService(
      accounts as never,
      graph as never,
      encryption as never,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  const run = (pin?: string, error: string | null = null) =>
    service.ensureRegistered(
      TENANT,
      { ...ACCOUNT, registration_error: error },
      'token',
      pin,
    );
  const sentPin = () => graph.registerPhoneNumber.mock.calls[0][2] as string;

  it('registers with a generated 6-digit PIN and stores it encrypted', async () => {
    await expect(run()).resolves.toEqual({
      registrationStatus: 'REGISTERED',
      registrationError: null,
    });

    expect(graph.registerPhoneNumber).toHaveBeenCalledWith(
      'pid-1',
      'token',
      expect.stringMatching(/^\d{6}$/),
    );
    expect(row.registration_pin).toBe(`enc(${sentPin()})`);
    expect(row.registration_status).toBe('REGISTERED');
    expect(row.registered_at).toBeInstanceOf(Date);
  });

  it('has the PIN stored BEFORE Meta is called', async () => {
    graph.registerPhoneNumber.mockImplementation(async (_i, _t, pin) => {
      expect(row.registration_pin).toBe(`enc(${pin})`);
    });
    await run();
    expect(graph.registerPhoneNumber).toHaveBeenCalled();
  });

  it('never logs or returns the PIN', async () => {
    const outcome = await run('918273');
    expect(logged.join('\n')).not.toContain('918273');
    expect(JSON.stringify(outcome)).not.toContain('918273');

    graph.registerPhoneNumber.mockRejectedValueOnce(metaError(133005));
    await run('918273');
    expect(logged.join('\n')).not.toContain('918273');
  });

  it('reuses the stored PIN on a later attempt', async () => {
    row.registration_pin = 'enc(111222)';
    await run();
    expect(sentPin()).toBe('111222');
  });

  it('carries over the PIN of a removed row for the same number', async () => {
    removedRow = { registration_pin: 'enc(333444)' };
    await run();
    expect(sentPin()).toBe('333444');
  });

  it('only records a number Meta already reports as registered', async () => {
    graph.getPhoneRegistrationStatus.mockResolvedValueOnce({
      status: 'CONNECTED',
      platformType: 'CLOUD_API',
    });

    await expect(run()).resolves.toMatchObject({
      registrationStatus: 'REGISTERED',
    });
    expect(graph.registerPhoneNumber).not.toHaveBeenCalled();
  });

  it('never registers a number that is on the WhatsApp Business app', async () => {
    graph.getPhoneRegistrationStatus.mockResolvedValueOnce({
      status: 'PENDING',
      isOnBizApp: true,
    });

    await expect(run('123456')).resolves.toMatchObject({
      registrationStatus: 'NOT_REQUIRED',
    });
    expect(graph.registerPhoneNumber).not.toHaveBeenCalled();
  });

  it('registers nothing when Meta cannot be asked', async () => {
    graph.getPhoneRegistrationStatus.mockRejectedValueOnce(new Error('down'));

    await expect(run()).rejects.toThrow('down');
    expect(graph.registerPhoneNumber).not.toHaveBeenCalled();
    expect(accounts.update).not.toHaveBeenCalled();
  });

  it.each([
    [133005, 'PIN_REQUIRED'],
    [133006, 'PHONE_NOT_VERIFIED'],
    [133008, 'PIN_THROTTLED'],
    [133009, 'PIN_THROTTLED'],
    [133016, 'RATE_LIMITED'],
    [100, 'FAILED'],
  ])('records Meta code %s as %s', async (code, reason) => {
    graph.registerPhoneNumber.mockRejectedValueOnce(metaError(code));

    await expect(run()).resolves.toEqual({
      registrationStatus: 'NOT_REGISTERED',
      registrationError: reason,
    });
  });

  it('drops a stored PIN Meta rejected, and does not retry without one', async () => {
    row.registration_pin = 'enc(111222)';
    graph.registerPhoneNumber.mockRejectedValueOnce(metaError(133005));
    await run();
    expect(row.registration_pin).toBeNull();

    graph.registerPhoneNumber.mockClear();
    await expect(run(undefined, 'PIN_REQUIRED')).resolves.toMatchObject({
      registrationError: 'PIN_REQUIRED',
    });
    expect(graph.registerPhoneNumber).not.toHaveBeenCalled();
  });

  it("uses the owner's PIN when one is supplied", async () => {
    await run('654321', 'PIN_REQUIRED');
    expect(sentPin()).toBe('654321');
    expect(row.registration_pin).toBe('enc(654321)');
  });

  it('keeps the stored PIN when a supplied one is wrong', async () => {
    row.registration_pin = 'enc(111222)';
    graph.registerPhoneNumber.mockRejectedValueOnce(metaError(133005));
    await run('000000');
    expect(row.registration_pin).toBe('enc(111222)');
  });

  describe('registerAccount (already-connected accounts)', () => {
    it('is scoped to the tenant', async () => {
      accounts.findOne.mockResolvedValueOnce(null);

      await expect(
        service.registerAccount(TENANT, 'foreign'),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(accounts.findOne.mock.calls[0][0].where).toMatchObject({
        id: 'foreign',
        tenant: { id: TENANT },
      });
      expect(graph.getPhoneRegistrationStatus).not.toHaveBeenCalled();
    });

    it.each([
      ['a Coexistence account', { onboarding_type: 'COEXISTENCE' }],
      ['a disconnected account', { connection_status: 'DISCONNECTED' }],
      ['an expired token', { token_expires_at: new Date(0) }],
    ])('refuses %s without calling Meta', async (_name, patch) => {
      Object.assign(row, patch);

      await expect(
        service.registerAccount(TENANT, 'acc-1'),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(graph.getPhoneRegistrationStatus).not.toHaveBeenCalled();
      expect(graph.registerPhoneNumber).not.toHaveBeenCalled();
    });

    it('registers with the decrypted account token', async () => {
      await expect(
        service.registerAccount(TENANT, 'acc-1'),
      ).resolves.toMatchObject({
        accountId: 'acc-1',
        registrationStatus: 'REGISTERED',
      });
      expect(graph.registerPhoneNumber.mock.calls[0][1]).toBe('token');
    });
  });
});
