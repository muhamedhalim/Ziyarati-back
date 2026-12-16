import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { WhatsappAccountService } from './whatsapp-account.service';
import { WhatsappAccountResolver } from './routing/whatsapp-account.resolver';
import { WhatsappAccount } from '../../entities/WhatsApp/WhatsappAccount';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { ErrorCode } from '../../common/errors';
import {
  WHATSAPP_ACCOUNT_MODE,
  WHATSAPP_CONNECTION_STATUS,
  WHATSAPP_PROVIDER,
} from './whatsapp.constants';
import {
  createMockRepository,
  createMockDataSource,
  createMockEntityManager,
  MockRepository,
} from '../../../test/utils/mock-factories';
import { UsageService } from '../subscription-billing/usage.service';
import { EncryptionService } from '../../common/crypto/encryption.service';
import { MetaGraphClient } from './meta/meta-graph.client';
import { AppError } from '../../common/errors';

const TENANT = 't1';

describe('WhatsappAccountService', () => {
  let service: WhatsappAccountService;
  let accounts: MockRepository;
  let branches: MockRepository;
  let resolver: { usableAccounts: jest.Mock };
  let dataSource: ReturnType<typeof createMockDataSource>;
  let usage: { withCountCap: jest.Mock };
  let graph: {
    unsubscribeAppFromWaba: jest.Mock;
    subscribeAppToWaba: jest.Mock;
  };
  let encryption: { decrypt: jest.Mock };
  // The transaction manager `remove` runs in: its repository is `accounts`,
  // and `query` records the advisory locks taken.
  let txManager: { query: jest.Mock; getRepository: jest.Mock };

  beforeEach(async () => {
    accounts = createMockRepository();
    branches = createMockRepository();
    branches.exists.mockResolvedValue(true);
    // `findEligible` delegates here so eligibility has ONE definition shared
    // with the send path.
    resolver = { usableAccounts: jest.fn().mockResolvedValue([]) };
    txManager = Object.assign(createMockEntityManager(), {
      query: jest.fn(async (..._args: unknown[]) => [] as unknown[]),
      getRepository: jest.fn(() => accounts),
    });
    dataSource = createMockDataSource(txManager as never);
    graph = {
      unsubscribeAppFromWaba: jest.fn(async () => 'unsubscribed'),
      subscribeAppToWaba: jest.fn(async () => undefined),
    };
    encryption = { decrypt: jest.fn((v: string) => `plain(${v})`) };
    // Admits every write unless a test says otherwise.
    usage = {
      withCountCap: jest.fn(
        async (
          _tenantId: string,
          _caps: unknown[],
          _count: unknown,
          write: (manager: unknown) => unknown,
        ) => write({ getRepository: () => accounts }),
      ),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        WhatsappAccountService,
        { provide: getRepositoryToken(WhatsappAccount), useValue: accounts },
        { provide: getRepositoryToken(Branch), useValue: branches },
        { provide: WhatsappAccountResolver, useValue: resolver },
        { provide: DataSource, useValue: dataSource },
        { provide: UsageService, useValue: usage },
        { provide: MetaGraphClient, useValue: graph },
        { provide: EncryptionService, useValue: encryption },
      ],
    }).compile();
    service = moduleRef.get(WhatsappAccountService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('create', () => {
    it('inserts under the plan’s WhatsApp number cap', async () => {
      accounts.save.mockResolvedValueOnce({ id: 'acc-1' });
      accounts.findOne.mockResolvedValueOnce({ id: 'acc-1' });

      await service.create(TENANT, {} as never);

      expect(usage.withCountCap).toHaveBeenCalledWith(
        TENANT,
        [{ resource: 'whatsappNumbers' }],
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('creates an UNCONNECTED slot — credentials only come from Embedded Signup', async () => {
      accounts.save.mockResolvedValueOnce({ id: 'acc-1' });
      accounts.findOne.mockResolvedValueOnce({
        id: 'acc-1',
        branch: { id: 'b1' },
      });

      await service.create(TENANT, { branchId: 'b1' } as never);

      expect(accounts.create).toHaveBeenCalledWith(
        expect.objectContaining({
          connection_status: WHATSAPP_CONNECTION_STATUS.PENDING,
          provider: WHATSAPP_PROVIDER.META_CLOUD,
          mode: WHATSAPP_ACCOUNT_MODE.CUSTOM,
        }),
      );
    });

    it('returns a SAFE view that never contains the access token', async () => {
      accounts.save.mockResolvedValueOnce({ id: 'acc-1' });
      accounts.findOne.mockResolvedValueOnce({
        id: 'acc-1',
        access_token: 'enc:v1:secret',
        branch: { id: 'b1' },
      });

      const res = (await service.create(TENANT, {
        branchId: 'b1',
      } as never)) as Record<string, unknown>;

      expect(res.access_token).toBeUndefined();
      expect(res.hasCredentials).toBe(true);
    });

    it('creates a TENANT-LEVEL account when no branch is given', async () => {
      accounts.save.mockResolvedValueOnce({ id: 'acc-1' });
      accounts.findOne.mockResolvedValueOnce({ id: 'acc-1' });

      await service.create(TENANT, {} as never);

      // branch === null ⇒ usable by every branch (see the entity docs).
      expect(accounts.create).toHaveBeenCalledWith(
        expect.objectContaining({ branch: null }),
      );
    });

    it('rejects a branch from another tenant with 422', async () => {
      branches.exists.mockResolvedValueOnce(false);
      await expect(
        service.create(TENANT, { branchId: 'x' } as never),
      ).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });
  });

  describe('default account selection', () => {
    it('unsets the previous default and sets the new one in ONE transaction', async () => {
      accounts.findOne.mockResolvedValue({
        id: 'acc-2',
        is_active: true,
        branch: null,
      });

      await service.setDefault(TENANT, 'acc-2');

      // The DB enforces at most one live default per tenant, so a set without
      // the unset in the same transaction would violate the unique index.
      expect(dataSource.transaction).toHaveBeenCalled();
      const mgr = dataSource.manager;
      expect(mgr.update).toHaveBeenCalledWith(
        WhatsappAccount,
        expect.objectContaining({ is_default: true }),
        { is_default: false },
      );
      expect(mgr.update).toHaveBeenCalledWith(
        WhatsappAccount,
        { id: 'acc-2' },
        { is_default: true },
      );
    });

    it('refuses to make an inactive account the default', async () => {
      accounts.findOne.mockResolvedValueOnce({
        id: 'acc-2',
        is_active: false,
        branch: null,
      });

      await expect(service.setDefault(TENANT, 'acc-2')).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
      });
    });

    it('clears the default flag when an account is deactivated', async () => {
      accounts.findOne.mockResolvedValue({
        id: 'acc-1',
        is_active: true,
        is_default: true,
        branch: null,
      });

      await service.setActive(TENANT, 'acc-1', false);

      // Otherwise the resolver would keep selecting a number that is switched off.
      expect(accounts.save).toHaveBeenCalledWith(
        expect.objectContaining({ is_active: false, is_default: false }),
      );
    });
  });

  describe('tenant isolation', () => {
    it("scopes every lookup to the caller's tenant", async () => {
      accounts.findOne.mockResolvedValueOnce({ id: 'acc-1', branch: null });

      await service.findOne(TENANT, 'acc-1');

      expect(accounts.findOne.mock.calls[0][0].where).toMatchObject({
        id: 'acc-1',
        tenant: { id: TENANT },
      });
    });

    it("returns 404 for another tenant's account", async () => {
      accounts.findOne.mockResolvedValueOnce(null);
      await expect(service.findOne(TENANT, 'foreign')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    });
  });

  describe('connectionStatus', () => {
    it('reports connected for an active, CONNECTED account with credentials', async () => {
      accounts.findOne.mockResolvedValueOnce({
        id: 'acc-1',
        is_active: true,
        access_token: 'enc:v1:x',
        phone_number_id: 'pid',
        waba_id: 'wid',
        connection_status: WHATSAPP_CONNECTION_STATUS.CONNECTED,
        branch: null,
      });

      expect((await service.connectionStatus(TENANT, 'acc-1')).connected).toBe(
        true,
      );
    });

    it('reports EXPIRED (not connected) once the token expiry has passed', async () => {
      accounts.findOne.mockResolvedValueOnce({
        id: 'acc-1',
        is_active: true,
        access_token: 'enc:v1:x',
        phone_number_id: 'pid',
        waba_id: 'wid',
        connection_status: WHATSAPP_CONNECTION_STATUS.CONNECTED,
        token_expires_at: new Date(Date.now() - 1000),
        branch: null,
      });

      const status = await service.connectionStatus(TENANT, 'acc-1');

      // The stored status still says CONNECTED; expiry is derived, so the UI
      // can tell the clinic to reconnect rather than just "not connected".
      expect(status.connectionStatus).toBe(WHATSAPP_CONNECTION_STATUS.EXPIRED);
      expect(status.connected).toBe(false);
    });

    it('is not connected while onboarding is still PENDING', async () => {
      accounts.findOne.mockResolvedValueOnce({
        id: 'acc-1',
        is_active: true,
        connection_status: WHATSAPP_CONNECTION_STATUS.PENDING,
        branch: null,
      });

      expect((await service.connectionStatus(TENANT, 'acc-1')).connected).toBe(
        false,
      );
    });
  });

  describe('disconnect', () => {
    const connected = () => ({
      id: 'acc-1',
      branch: null,
      is_active: true,
      is_default: true,
      access_token: 'enc:v1:secret',
      connection_status: WHATSAPP_CONNECTION_STATUS.CONNECTED,
    });

    it('marks the account DISCONNECTED so the sender refuses it', async () => {
      accounts.findOne.mockResolvedValue(connected());

      await service.disconnect(TENANT, 'acc-1');

      expect(accounts.save).toHaveBeenCalledWith(
        expect.objectContaining({
          connection_status: WHATSAPP_CONNECTION_STATUS.DISCONNECTED,
        }),
      );
    });

    it('stops the account being the default', async () => {
      accounts.findOne.mockResolvedValue(connected());

      await service.disconnect(TENANT, 'acc-1');

      // A number that cannot send must not be what everything falls back to.
      expect(accounts.save).toHaveBeenCalledWith(
        expect.objectContaining({ is_default: false }),
      );
    });

    it('PRESERVES the row and its history — it is not a delete', async () => {
      accounts.findOne.mockResolvedValue(connected());

      await service.disconnect(TENANT, 'acc-1');

      // Conversations/campaigns/audit rows reference this account.
      expect(accounts.softRemove).not.toHaveBeenCalled();
      expect(accounts.delete).not.toHaveBeenCalled();
    });

    it('keeps the credential (blocking comes from status, not a wiped token)', async () => {
      accounts.findOne.mockResolvedValue(connected());

      await service.disconnect(TENANT, 'acc-1');

      // Reconnect overwrites it anyway; wiping here buys nothing and makes
      // diagnosing a failed disconnect harder. It stays encrypted at rest.
      expect(accounts.save).toHaveBeenCalledWith(
        expect.objectContaining({ access_token: 'enc:v1:secret' }),
      );
    });

    it("is tenant-scoped — another tenant's account is a 404", async () => {
      accounts.findOne.mockResolvedValueOnce(null);
      await expect(service.disconnect(TENANT, 'foreign')).rejects.toMatchObject(
        {
          code: ErrorCode.NOT_FOUND,
        },
      );
    });

    it('is idempotent for an already-disconnected account', async () => {
      accounts.findOne.mockResolvedValue({
        ...connected(),
        is_default: false,
        connection_status: WHATSAPP_CONNECTION_STATUS.DISCONNECTED,
      });

      await expect(service.disconnect(TENANT, 'acc-1')).resolves.toBeDefined();
    });
  });

  describe('findEligible', () => {
    it('delegates eligibility to the resolver — one definition, two readers', async () => {
      resolver.usableAccounts.mockResolvedValueOnce([{ id: 'acc-1' }]);
      accounts.find.mockResolvedValueOnce([{ id: 'acc-1', branch: null }]);

      await service.findEligible(TENANT);

      // If the UI applied its own rules they would drift from the sender's.
      expect(resolver.usableAccounts).toHaveBeenCalledWith(TENANT);
    });

    it('returns SAFE views only (no access token)', async () => {
      resolver.usableAccounts.mockResolvedValueOnce([{ id: 'acc-1' }]);
      accounts.find.mockResolvedValueOnce([
        { id: 'acc-1', branch: null, access_token: 'enc:v1:secret' },
      ]);

      const [view] = (await service.findEligible(TENANT)) as Record<
        string,
        unknown
      >[];

      expect(view.access_token).toBeUndefined();
      expect(view.hasCredentials).toBe(true);
    });

    it('returns an empty list when nothing can send', async () => {
      resolver.usableAccounts.mockResolvedValueOnce([]);
      accounts.find.mockResolvedValueOnce([]);

      await expect(service.findEligible(TENANT)).resolves.toEqual([]);
    });
  });

  describe('remove', () => {
    const connected = (over: Record<string, unknown> = {}) => ({
      id: 'acc-1',
      branch: null,
      waba_id: '5550001',
      access_token: 'enc:v1:tok',
      ...over,
    });
    // `remove` reads the row twice: `loadEntity`, then again under the lock.
    const readsLive = (row: Record<string, unknown>) =>
      accounts.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(row);

    it('soft-removes so the phone number can be reconnected later', async () => {
      accounts.findOne.mockResolvedValue({ id: 'acc-1', branch: null });

      await service.remove(TENANT, 'acc-1');

      // The phone_number_id unique index is partial on deleted_at IS NULL.
      expect(accounts.softRemove).toHaveBeenCalled();
    });

    it('never hard-deletes — history in conversations/templates/campaigns must survive', async () => {
      accounts.findOne.mockResolvedValue({ id: 'acc-1', branch: null });

      await service.remove(TENANT, 'acc-1');

      expect(accounts.delete).not.toHaveBeenCalled();
      expect(accounts.remove).not.toHaveBeenCalled();
    });

    it("is tenant-scoped — another tenant's account is a 404, never removed", async () => {
      accounts.findOne.mockResolvedValueOnce(null);

      await expect(service.remove(TENANT, 'foreign')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(accounts.softRemove).not.toHaveBeenCalled();
      expect(graph.unsubscribeAppFromWaba).not.toHaveBeenCalled();
      expect(accounts.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'foreign', tenant: { id: TENANT } },
        }),
      );
    });

    it('unsubscribes the app from the WABA when the last live number on it is removed', async () => {
      readsLive(connected()).mockResolvedValue(null);
      accounts.count.mockResolvedValueOnce(0);

      await service.remove(TENANT, 'acc-1');

      expect(txManager.query).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        ['wa-waba:5550001'],
      );
      // The count is NOT tenant-scoped: the subscription belongs to the WABA.
      expect(accounts.count).toHaveBeenCalledWith({
        where: { waba_id: '5550001', deleted_at: expect.anything() },
      });
      expect(encryption.decrypt).toHaveBeenCalledWith('enc:v1:tok');
      expect(graph.unsubscribeAppFromWaba).toHaveBeenCalledWith(
        '5550001',
        'plain(enc:v1:tok)',
      );
      expect(graph.subscribeAppToWaba).not.toHaveBeenCalled();
    });

    it('commits the local delete BEFORE calling Meta', async () => {
      const order: string[] = [];
      readsLive(connected()).mockResolvedValue(null);
      accounts.count.mockResolvedValueOnce(0);
      accounts.softRemove.mockImplementationOnce(async (e: unknown) => {
        order.push('softRemove');
        return e;
      });
      graph.unsubscribeAppFromWaba.mockImplementationOnce(async () => {
        order.push('unsubscribe');
        return 'unsubscribed';
      });

      await service.remove(TENANT, 'acc-1');

      expect(order).toEqual(['softRemove', 'unsubscribe']);
    });

    it('keeps the subscription while another live number still uses the WABA', async () => {
      readsLive(connected());
      accounts.count.mockResolvedValueOnce(1);

      await service.remove(TENANT, 'acc-1');

      expect(accounts.softRemove).toHaveBeenCalled();
      expect(graph.unsubscribeAppFromWaba).not.toHaveBeenCalled();
    });

    it('does not call Meta for an account that never had a WABA', async () => {
      readsLive({ id: 'acc-1', branch: null });

      await service.remove(TENANT, 'acc-1');

      expect(txManager.query).not.toHaveBeenCalled();
      expect(graph.unsubscribeAppFromWaba).not.toHaveBeenCalled();
    });

    it('skips Meta when the account never received a credential', async () => {
      readsLive(connected({ access_token: null }));
      accounts.count.mockResolvedValueOnce(0);

      await service.remove(TENANT, 'acc-1');

      expect(graph.unsubscribeAppFromWaba).not.toHaveBeenCalled();
      expect(encryption.decrypt).not.toHaveBeenCalled();
    });

    it('a failed unsubscribe never undoes the delete, is logged without the token, and does not throw', async () => {
      const warn = jest
        .spyOn(
          (service as unknown as { logger: { warn: (m: unknown) => void } })
            .logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      readsLive(connected());
      accounts.count.mockResolvedValueOnce(0);
      graph.unsubscribeAppFromWaba.mockRejectedValueOnce(
        new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'Meta rejected the request: no permission',
          internalContext: {
            httpStatus: 403,
            metaCode: 200,
            metaSubcode: 1349174,
          },
        }),
      );

      await expect(service.remove(TENANT, 'acc-1')).resolves.toBeUndefined();

      expect(accounts.softRemove).toHaveBeenCalled();
      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain('META_WABA_UNSUBSCRIBE_FAILED');
      expect(line).toContain('http=403');
      expect(line).toContain('subcode=1349174');
      expect(line).not.toContain('tok');
      // No restore attempt after a failed unsubscribe — nothing was changed.
      expect(graph.subscribeAppToWaba).not.toHaveBeenCalled();
    });

    it('restores the subscription when a signup saved a live row on the WABA meanwhile', async () => {
      readsLive(connected())
        // re-check after unsubscribe: a reconnect landed in between
        .mockResolvedValueOnce({ id: 'acc-2', access_token: 'enc:v1:new' });
      accounts.count.mockResolvedValueOnce(0);

      await service.remove(TENANT, 'acc-1');

      expect(graph.unsubscribeAppFromWaba).toHaveBeenCalledTimes(1);
      expect(graph.subscribeAppToWaba).toHaveBeenCalledWith(
        '5550001',
        'plain(enc:v1:new)',
      );
      // Both checks ran under the WABA lock.
      expect(
        txManager.query.mock.calls.filter(
          (c) => c[1]?.[0] === 'wa-waba:5550001',
        ),
      ).toHaveLength(2);
    });

    it('a duplicate remove of the same account is a 404 and never calls Meta twice', async () => {
      readsLive(connected())
        .mockResolvedValueOnce(null) // restore re-check: none live
        .mockResolvedValueOnce(null); // second DELETE: soft-deleted rows are invisible
      accounts.count.mockResolvedValueOnce(0);

      await service.remove(TENANT, 'acc-1');
      await expect(service.remove(TENANT, 'acc-1')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });

      expect(graph.unsubscribeAppFromWaba).toHaveBeenCalledTimes(1);
      expect(accounts.softRemove).toHaveBeenCalledTimes(1);
    });

    it('a concurrent DELETE that committed first makes this one a 404 with no second Meta call', async () => {
      accounts.findOne
        .mockResolvedValueOnce(connected()) // loadEntity, before the lock
        .mockResolvedValueOnce(null); // under the lock: already soft-deleted

      await expect(service.remove(TENANT, 'acc-1')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });

      expect(accounts.findOne).toHaveBeenLastCalledWith({
        where: {
          id: 'acc-1',
          tenant: { id: TENANT },
          deleted_at: expect.anything(),
        },
      });
      expect(accounts.softRemove).not.toHaveBeenCalled();
      expect(graph.unsubscribeAppFromWaba).not.toHaveBeenCalled();
    });

    it('refuses (409) when a reconnect moved the number to another WABA mid-removal', async () => {
      accounts.findOne
        .mockResolvedValueOnce(connected())
        .mockResolvedValueOnce(connected({ waba_id: '5550002' }));

      await expect(service.remove(TENANT, 'acc-1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });

      expect(accounts.softRemove).not.toHaveBeenCalled();
      expect(graph.unsubscribeAppFromWaba).not.toHaveBeenCalled();
    });

    it("unsubscribes with the row's CURRENT credential (a reconnect may have rotated it)", async () => {
      accounts.findOne
        .mockResolvedValueOnce(connected())
        .mockResolvedValueOnce(connected({ access_token: 'enc:v1:rotated' }))
        .mockResolvedValue(null);
      accounts.count.mockResolvedValueOnce(0);

      await service.remove(TENANT, 'acc-1');

      expect(graph.unsubscribeAppFromWaba).toHaveBeenCalledWith(
        '5550001',
        'plain(enc:v1:rotated)',
      );
    });
  });
});
