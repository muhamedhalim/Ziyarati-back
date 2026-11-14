import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { LOG_EVENT } from './log-events';

/**
 * P1 (infra audit 2026-11-13): the CloudWatch metric filters in infra/terraform/modules/monitoring/p1-alarms.tf
 * match these event names as plain strings. Renaming one here without the filter would silently blind an alarm,
 * so the names are pinned from both sides.
 */
describe('P1 alarm event names', () => {
  const tf = readFileSync(
    join(__dirname, '../../../infra/terraform/modules/monitoring/p1-alarms.tf'),
    'utf8',
  );

  it.each([
    LOG_EVENT.QUEUE_DLQ_DEPTH_HIGH,
    LOG_EVENT.JOB_STALLED,
    LOG_EVENT.DATABASE_QUERY_FAILED,
    LOG_EVENT.SUBSCRIPTION_RENEWAL_COMPLETED,
    LOG_EVENT.SUBSCRIPTION_RENEWAL_DECLINED,
    LOG_EVENT.SUBSCRIPTION_RENEWAL_FAILED,
    LOG_EVENT.EMAIL_SEND_FAILED,
    LOG_EVENT.WEBHOOK_PROCESSING_FAILED,
    LOG_EVENT.CAMPAIGN_SENDING_SUSPENDED,
  ])('the CloudWatch filters match %s', (event) => {
    expect(tf).toContain(`\\"${event}\\"`);
  });

  it('pins the literal values', () => {
    expect(LOG_EVENT.SUBSCRIPTION_RENEWAL_COMPLETED).toBe('subscription.renewal.completed');
    expect(LOG_EVENT.SUBSCRIPTION_RENEWAL_DECLINED).toBe('subscription.renewal.declined');
    expect(LOG_EVENT.SUBSCRIPTION_RENEWAL_FAILED).toBe('subscription.renewal.failed');
  });
});
