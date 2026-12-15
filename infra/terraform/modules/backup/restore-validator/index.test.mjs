// node --test infra/terraform/modules/backup/restore-validator/index.test.mjs
// Offline: makeHandler gets an in-memory fake client that records every command (no AWS SDK needed).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const PLAN = 'arn:aws:backup:eu-central-1:111111111111:restore-testing-plan:zt_production_rds_monthly-abc';
let state;

function reset(over = {}) {
  state = {
    sent: [],
    job: {
      CreatedBy: { RestoreTestingPlanArn: PLAN },
      ResourceType: 'RDS',
      Status: 'COMPLETED',
      CreatedResourceArn: 'arn:aws:rds:eu-central-1:111111111111:db:awsbackup-restore-test-xyz',
    },
    db: { DBInstanceStatus: 'available', Endpoint: { Address: 'restored.host' }, StorageEncrypted: true, KmsKeyId: 'arn:aws:kms:eu-central-1:111111111111:key/k1' },
    exitCode: 0,
    ...over,
  };
}

class Cmd { constructor(input) { this.input = input; } }
const names = ['DescribeRestoreJob', 'PutRestoreValidationResult', 'DescribeDBInstances', 'RunTask', 'DescribeTasks'];
const C = Object.fromEntries(names.map((n) => [n, class extends Cmd { static n = n; }]));
const client = {
  async send(c) {
    const n = c.constructor.n;
    state.sent.push({ n, input: c.input });
    switch (n) {
      case 'DescribeRestoreJob': return state.job;
      case 'DescribeDBInstances': return { DBInstances: [state.db] };
      case 'RunTask': return { tasks: [{ taskArn: 'arn:aws:ecs:eu-central-1:111111111111:task/zt-production/t1' }] };
      case 'DescribeTasks': return { tasks: [{ lastStatus: 'STOPPED', containers: [{ name: 'validator', exitCode: state.exitCode }] }] };
      default: return {};
    }
  },
};
const env = {
  RESTORE_TESTING_PLAN_ARN: PLAN,
  PRODUCTION_DB_IDENTIFIER: 'zt-production-pg',
  CLUSTER_ARN: 'arn:aws:ecs:eu-central-1:111111111111:cluster/zt-production',
  TASK_DEFINITION_ARN: 'arn:aws:ecs:eu-central-1:111111111111:task-definition/zt-production-restore-validator:1',
  SUBNET_IDS: '["subnet-a"]',
  SECURITY_GROUP_IDS: '["sg-worker"]',
  LOG_GROUP: '/ziyaratech/production/ops',
  EXPECTED_KMS_KEY_ARN: 'arn:aws:kms:eu-central-1:111111111111:key/k1',
};
const { makeHandler, identifierFromArn } = await import('./index.mjs');
const handler = makeHandler({ backup: client, rds: client, ecs: client, C, env, pollMs: 0 });

const ctx = { getRemainingTimeInMillis: () => 900_000 };
const event = { detail: { restoreJobId: 'job-1', status: 'COMPLETED' } };
const reported = () => state.sent.filter((s) => s.n === 'PutRestoreValidationResult').map((s) => s.input);

beforeEach(() => reset());

test('identifierFromArn reads only RDS DB instance ARNs', () => {
  assert.equal(identifierFromArn('arn:aws:rds:eu-central-1:1:db:abc'), 'abc');
  assert.equal(identifierFromArn('arn:aws:rds:eu-central-1:1:cluster:abc'), null);
  assert.equal(identifierFromArn(undefined), null);
});

test('passing checks are reported SUCCESSFUL, with PGHOST set to the restored endpoint', async () => {
  const out = await handler(event, ctx);
  assert.equal(out.status, 'SUCCESSFUL');
  assert.deepEqual(reported().map((r) => r.ValidationStatus), ['SUCCESSFUL']);
  const run = state.sent.find((s) => s.n === 'RunTask').input;
  assert.deepEqual(run.overrides.containerOverrides[0].environment, [{ name: 'PGHOST', value: 'restored.host' }]);
  assert.equal(run.networkConfiguration.awsvpcConfiguration.assignPublicIp, 'DISABLED');
});

test('a failing check is reported FAILED and throws so the Errors alarm pages', async () => {
  reset({ exitCode: 1 });
  await assert.rejects(handler(event, ctx), /data checks failed: exit 1/);
  assert.deepEqual(reported().map((r) => r.ValidationStatus), ['FAILED']);
});

test('an unencrypted restored copy fails before any task runs', async () => {
  reset({ db: { DBInstanceStatus: 'available', Endpoint: { Address: 'restored.host' }, StorageEncrypted: false } });
  await assert.rejects(handler(event, ctx), /not encrypted at rest/);
  assert.equal(state.sent.some((s) => s.n === 'RunTask'), false);
  assert.deepEqual(reported().map((r) => r.ValidationStatus), ['FAILED']);
});

test('the success message names the KMS key of the restored copy', async () => {
  const out = await handler(event, ctx);
  assert.match(out.message, /storage encrypted \(arn:aws:kms:eu-central-1:111111111111:key\/k1\)/);
});

test('the production instance is refused before any task runs', async () => {
  reset({ job: { CreatedBy: { RestoreTestingPlanArn: PLAN }, ResourceType: 'RDS', Status: 'COMPLETED', CreatedResourceArn: 'arn:aws:rds:eu-central-1:111111111111:db:zt-production-pg' } });
  await assert.rejects(handler(event, ctx), /production instance/);
  assert.equal(state.sent.some((s) => s.n === 'RunTask'), false);
  assert.deepEqual(reported().map((r) => r.ValidationStatus), ['FAILED']);
});

test('restore jobs from anything but our restore testing plan are ignored', async () => {
  reset({ job: { CreatedBy: {}, ResourceType: 'RDS', Status: 'COMPLETED', CreatedResourceArn: 'arn:aws:rds:eu-central-1:1:db:manual-restore' } });
  const out = await handler(event, ctx);
  assert.equal(out.skipped, 'not this restore testing plan');
  assert.equal(reported().length, 0);
  assert.equal(state.sent.some((s) => s.n === 'RunTask'), false);
});

test('events without a restore job id do nothing', async () => {
  assert.deepEqual(await handler({}, ctx), { skipped: 'no restoreJobId' });
  assert.equal(state.sent.length, 0);
});

test('a copy encrypted with a different KMS key fails before any task runs', async () => {
  reset({ db: { DBInstanceStatus: 'available', Endpoint: { Address: 'restored.host' }, StorageEncrypted: true, KmsKeyId: 'arn:aws:kms:eu-central-1:111111111111:key/aws-managed' } });
  await assert.rejects(handler(event, ctx), /not the expected customer-managed key/);
  assert.equal(state.sent.some((s) => s.n === 'RunTask'), false);
  assert.deepEqual(reported().map((r) => r.ValidationStatus), ['FAILED']);
});

test('a copy whose key is not reported fails when a key is expected', async () => {
  reset({ db: { DBInstanceStatus: 'available', Endpoint: { Address: 'restored.host' }, StorageEncrypted: true } });
  await assert.rejects(handler(event, ctx), /unreported key/);
});
