import { WorkflowRecipientResolver } from './workflow-recipient.resolver';
import { WORKFLOW_RECIPIENT_TYPE } from './workflow.constants';

describe('WorkflowRecipientResolver — opt-out', () => {
  const customers = { findOne: jest.fn() };
  const staff = { findOne: jest.fn() };
  const resolver = new WorkflowRecipientResolver(
    customers as never,
    staff as never,
  );

  beforeEach(() => jest.resetAllMocks());

  it('carries the CUSTOMER opted_out_at through', async () => {
    const at = new Date('2026-10-01');
    customers.findOne.mockResolvedValue({
      phone: '9665',
      email: 'a@b.c',
      opted_out_at: at,
    });
    await expect(
      resolver.resolve('t1', WORKFLOW_RECIPIENT_TYPE.CUSTOMER, {
        customerId: 'c1',
      }),
    ).resolves.toEqual({ phone: '9665', email: 'a@b.c', optedOutAt: at });
  });

  it('reports null (not undefined) for a customer who never opted out', async () => {
    customers.findOne.mockResolvedValue({ phone: '9665', email: null });
    const res = await resolver.resolve('t1', WORKFLOW_RECIPIENT_TYPE.CUSTOMER, {
      customerId: 'c1',
    });
    expect(res?.optedOutAt).toBeNull();
  });

  it('a STAFF recipient never carries an opt-out', async () => {
    staff.findOne.mockResolvedValue({ user: { phone: '9661', email: 'd@c.d' } });
    const res = await resolver.resolve('t1', WORKFLOW_RECIPIENT_TYPE.STAFF, {
      staffId: 's1',
    });
    expect(res).toEqual({ phone: '9661', email: 'd@c.d' });
    expect(res).not.toHaveProperty('optedOutAt');
  });
});
