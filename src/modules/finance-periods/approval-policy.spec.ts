import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { assertApprovalAllowed } from './approval-policy';

const manager = (holders: number) => {
  const query = jest.fn(async () => [{ holders }]);
  return { m: { query } as unknown as EntityManager, query };
};

describe('assertApprovalAllowed (FR-066, OD-16)', () => {
  const PERM = 'treasury.adjust.approve';

  it('a different approver is never a self-approval and costs no query', async () => {
    const { m, query } = manager(5);
    await expect(
      assertApprovalAllowed(m, 't1', 'actor', 'someone-else', PERM),
    ).resolves.toEqual({ selfApproval: false });
    expect(query).not.toHaveBeenCalled();
  });

  it('a system-created item (null creator) is never a self-approval', async () => {
    const { m, query } = manager(5);
    await expect(
      assertApprovalAllowed(m, 't1', 'actor', null, PERM),
    ).resolves.toEqual({ selfApproval: false });
    expect(query).not.toHaveBeenCalled();
  });

  it('own item + another holder exists → 403 SELF_APPROVAL_NOT_ALLOWED', async () => {
    const { m } = manager(1);
    const err = await assertApprovalAllowed(m, 't1', 'a', 'a', PERM).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(ErrorCode.SELF_APPROVAL_NOT_ALLOWED);
    expect((err as AppError).statusCode).toBe(403);
  });

  it('own item + sole holder → allowed and flagged', async () => {
    const { m } = manager(0);
    await expect(
      assertApprovalAllowed(m, 't1', 'a', 'a', PERM),
    ).resolves.toEqual({ selfApproval: true });
  });

  it('uses ONE statement scoped by tenant, actor exclusion, permission, active and not deleted', async () => {
    const { m, query } = manager(0);
    await assertApprovalAllowed(m, 'tenant-X', 'a', 'a', PERM);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(params).toEqual(['tenant-X', 'a', PERM]);
    expect(sql).toMatch(/"tenantId" = \$1/);
    expect(sql).toMatch(/u\."id" <> \$2/);
    expect(sql).toMatch(/p\."slug" = \$3/);
    expect(sql).toMatch(/"is_active" = true/);
    expect(sql).toMatch(/"deleted_at" IS NULL/);
  });
});
