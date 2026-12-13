import { WhatsappMessageRouter } from './whatsapp-message.router';
import { WhatsappAccountResolver } from './whatsapp-account.resolver';

describe('WhatsappMessageRouter', () => {
  let router: WhatsappMessageRouter;
  let resolver: {
    byId: jest.Mock;
    forBranch: jest.Mock;
    forBranchOnWaba: jest.Mock;
  };

  beforeEach(() => {
    resolver = {
      byId: jest.fn().mockResolvedValue({ id: 'acc' }),
      forBranch: jest.fn().mockResolvedValue({ id: 'branch-acc' }),
      forBranchOnWaba: jest.fn().mockResolvedValue({ id: 'waba-acc' }),
    };
    router = new WhatsappMessageRouter(
      resolver as unknown as WhatsappAccountResolver,
    );
  });

  it('routes by explicit accountId when provided (takes precedence)', async () => {
    await router.resolveForSend('tenant-1', {
      accountId: 'acc-9',
      branchId: 'b-1',
    });
    expect(resolver.byId).toHaveBeenCalledWith('tenant-1', 'acc-9');
    expect(resolver.forBranch).not.toHaveBeenCalled();
  });

  it('routes by branch (hybrid CUSTOM→PLATFORM) when no accountId is given', async () => {
    await router.resolveForSend('tenant-1', { branchId: 'b-1' });
    expect(resolver.forBranch).toHaveBeenCalledWith('tenant-1', 'b-1');
    expect(resolver.byId).not.toHaveBeenCalled();
  });

  it('resolves the tenant default when neither account nor branch is given', async () => {
    await router.resolveForSend('tenant-1');
    expect(resolver.forBranch).toHaveBeenCalledWith('tenant-1', undefined);
  });

  it("routes onto the template's WABA when one is given (sender chosen from the template)", async () => {
    await router.resolveForSend('tenant-1', {
      branchId: 'b-1',
      wabaId: 'waba-B',
    });
    expect(resolver.forBranchOnWaba).toHaveBeenCalledWith(
      'tenant-1',
      'b-1',
      'waba-B',
    );
    expect(resolver.forBranch).not.toHaveBeenCalled();
  });

  it('an explicit accountId still wins over wabaId (the WABA rule then refuses a mismatch)', async () => {
    await router.resolveForSend('tenant-1', {
      accountId: 'acc-9',
      wabaId: 'waba-B',
    });
    expect(resolver.byId).toHaveBeenCalledWith('tenant-1', 'acc-9');
    expect(resolver.forBranchOnWaba).not.toHaveBeenCalled();
  });
});
