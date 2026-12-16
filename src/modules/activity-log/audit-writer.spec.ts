import { auditRow, writeAuditLog } from './audit-writer';
import { ACTIVITY_ENTITY_LABEL_MAX } from './activity-log.constants';
import { ActivityAuditService } from './activity-audit.service';
import { CampaignAuditService } from '../campaigns/campaign-audit.service';
import { CAMPAIGN_AUDIT_ACTION } from '../campaigns/campaign-audit.service';
import { UsageAuditService } from '../platform-usage/usage-audit.service';
import { ApiKeyAuditService } from '../platform/api-key-audit.service';

function repo() {
  return {
    create: jest.fn((row: unknown) => row),
    save: jest.fn().mockResolvedValue(undefined),
  };
}

describe('audit writer (D-02): one row shape, one failure policy', () => {
  it('maps every context field onto the audit_logs row', () => {
    expect(
      auditRow({
        tenantId: 't1',
        action: 'x.done',
        entityType: 'Thing',
        entityId: 'e1',
        actorUserId: 'u1',
        branchId: 'b1',
        ip: '10.0.0.1',
        entityLabel: '  Label  ',
        before: { a: 1 },
        after: { a: 2 },
      }),
    ).toEqual({
      tenant: { id: 't1' },
      user: { id: 'u1' },
      branch: { id: 'b1' },
      action: 'x.done',
      entity_type: 'Thing',
      entity_id: 'e1',
      ip_address: '10.0.0.1',
      entity_label: 'Label',
      old_values: { a: 1 },
      new_values: { a: 2 },
    });
  });

  it('writes a platform-scope row with no tenant and omits absent fields', () => {
    expect(
      auditRow({
        tenantId: null,
        action: 'p.done',
        entityType: 'platform_usage',
      }),
    ).toEqual({ action: 'p.done', entity_type: 'platform_usage' });
  });

  it('truncates the label to the column width', () => {
    const row = auditRow({
      tenantId: 't1',
      action: 'x',
      entityType: 'T',
      entityLabel: 'a'.repeat(ACTIVITY_ENTITY_LABEL_MAX + 40),
    });
    expect(row.entity_label).toHaveLength(ACTIVITY_ENTITY_LABEL_MAX);
  });

  it('never throws; logs a failed write at error with the stable marker and no metadata', async () => {
    const r = repo();
    r.save.mockRejectedValue(new Error('db down'));
    const logger = { error: jest.fn() };
    await expect(
      writeAuditLog(
        r as never,
        {
          tenantId: 't1',
          action: 'x.done',
          entityType: 'Thing',
          entityId: 'e1',
          after: { secretish: 'value-never-logged' },
        },
        logger,
      ),
    ).resolves.toBeUndefined();
    const line = logger.error.mock.calls[0][0] as string;
    expect(line).toMatch(
      /^\[audit\] write failed \(action=x\.done, tenant=t1, entity=Thing:e1\): db down$/,
    );
    expect(line).not.toContain('value-never-logged');
  });

  it('every adapter writes through the same core (actor kept, failure at error)', async () => {
    const r = repo();
    await new CampaignAuditService(r as never).record(
      CAMPAIGN_AUDIT_ACTION.LAUNCHED,
      't1',
      'c1',
      { channel: 'EMAIL' },
      'u1',
    );
    await new UsageAuditService(r as never).record(
      'usage.viewed',
      'u2',
      '1.2.3.4',
      'e2',
    );
    await new ApiKeyAuditService(r as never).record(
      'api_key.created' as never,
      null,
      'u3',
      'k1',
      undefined,
    );
    await new ActivityAuditService(r as never).record({
      tenantId: 't1',
      action: 'a.b',
      entityType: 'T',
      actorUserId: 'u4',
    });
    expect(r.save.mock.calls.map((c) => c[0])).toEqual([
      {
        tenant: { id: 't1' },
        user: { id: 'u1' },
        action: 'campaign.launched',
        entity_type: 'Campaign',
        entity_id: 'c1',
        new_values: { channel: 'EMAIL' },
      },
      {
        user: { id: 'u2' },
        action: 'usage.viewed',
        entity_type: 'platform_usage',
        entity_id: 'e2',
        ip_address: '1.2.3.4',
      },
      {
        user: { id: 'u3' },
        action: 'api_key.created',
        entity_type: 'ApiKey',
        entity_id: 'k1',
      },
      {
        tenant: { id: 't1' },
        user: { id: 'u4' },
        action: 'a.b',
        entity_type: 'T',
      },
    ]);
  });
});
