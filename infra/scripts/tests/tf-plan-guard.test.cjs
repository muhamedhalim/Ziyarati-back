// Offline test for infra/scripts/tf-plan-guard.cjs (P0-2). No AWS, no Terraform: synthetic plan JSON.
//   node --test infra/scripts/tests/tf-plan-guard.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'tf-plan-guard.cjs');
const WORKFLOW = path.resolve(__dirname, '../../../.github/workflows/terraform.yml');
const { evaluate, parsePlanJson, isProtectedType } = require(SCRIPT);

const RDS = 'module.platform.module.rds.aws_db_instance.this';

function rc(address, type, actions, before, after, extra = {}) {
  return { address, type, name: address.split('.').pop(), change: { actions, before, after, ...extra } };
}
function plan(...changes) {
  return { format_version: '1.2', terraform_version: '1.16.5', resource_changes: changes };
}
function run(planObject, args = [], rawInput) {
  const input = rawInput !== undefined ? rawInput : JSON.stringify(planObject);
  return spawnSync(process.execPath, [SCRIPT, '-', ...args], { input, encoding: 'utf8' });
}

test('a plan with no changes passes', () => {
  const r = run(plan(rc(RDS, 'aws_db_instance', ['no-op'], { multi_az: false }, { multi_az: false })));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /0 blocked/);
});

test('replacing the RDS instance is blocked and names the attribute forcing it', () => {
  const p = plan(rc(RDS, 'aws_db_instance', ['delete', 'create'], { availability_zone: 'eu-central-1a' }, { availability_zone: 'eu-central-1b' }, { replace_paths: [['availability_zone']] }));
  p.resource_changes[0].action_reason = 'replace_because_cannot_update';
  const r = run(p);
  assert.equal(r.status, 1);
  assert.match(r.stdout, new RegExp(`BLOCKED  ${RDS.replace(/\./g, '\\.')}: replace \\(replace_because_cannot_update; forced by availability_zone\\)`));
  assert.match(r.stdout, /allow_destroy/);
});

test('create-before-destroy replacement order is also a replacement', () => {
  const r = run(plan(rc('module.platform.module.network.aws_security_group.ecs', 'aws_security_group', ['create', 'delete'], {}, {})));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /BLOCKED .*aws_security_group\.ecs: replace/);
});

test('an exact allow_destroy entry lets a reviewed replacement through, and only that one', () => {
  const p = plan(
    rc(RDS, 'aws_db_instance', ['delete', 'create'], {}, {}),
    rc('module.platform.module.network.aws_eip.nat[1]', 'aws_eip', ['delete'], {}, null),
  );
  const r = run(p, ['--allow', RDS]);
  assert.equal(r.status, 1, 'the EIP deletion is still blocked');
  assert.match(r.stdout, /ALLOWED .*aws_db_instance\.this/);
  assert.match(r.stdout, /BLOCKED .*aws_eip\.nat\[1\]: delete/);
  const both = run(p, ['--allow', `${RDS}, module.platform.module.network.aws_eip.nat[1]`]);
  assert.equal(both.status, 0, both.stdout);
});

test('an allow_destroy entry that matches nothing is reported (typo protection)', () => {
  const r = run(plan(), ['--allow', 'module.platform.module.rds.aws_db_instance.thsi']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /WARNING  allow_destroy entry matched nothing in this plan: module\.platform\.module\.rds\.aws_db_instance\.thsi/);
});

test('superseded ECS task definitions may be replaced (every deploy does this)', () => {
  const r = run(plan(rc('module.platform.module.ecs.aws_ecs_task_definition.this["api"]', 'aws_ecs_task_definition', ['delete', 'create'], {}, {})));
  assert.equal(r.status, 0, r.stdout);
});

test('deleting an unprotected resource (an alarm) passes', () => {
  const r = run(plan(rc('module.platform.module.monitoring.aws_cloudwatch_metric_alarm.x', 'aws_cloudwatch_metric_alarm', ['delete'], {}, null)));
  assert.equal(r.status, 0);
});

test('turning RDS deletion protection off is blocked; turning it on is not', () => {
  const off = run(plan(rc(RDS, 'aws_db_instance', ['update'], { deletion_protection: true }, { deletion_protection: false })));
  assert.equal(off.status, 1);
  assert.match(off.stdout, /turns RDS deletion protection off \(deletion_protection\)/);
  const on = run(plan(rc(RDS, 'aws_db_instance', ['update'], { deletion_protection: false }, { deletion_protection: true })));
  assert.equal(on.status, 0, on.stdout);
});

test('setting backup retention to 0 (no PITR) is blocked', () => {
  const r = run(plan(rc(RDS, 'aws_db_instance', ['update'], { backup_retention_period: 35 }, { backup_retention_period: 0 })));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /point-in-time recovery off/);
});

test('S3 force_destroy, a disabled KMS key and a zero secret recovery window are blocked', () => {
  const r = run(plan(
    rc('module.platform.module.s3_uploads.aws_s3_bucket.this', 'aws_s3_bucket', ['update'], { force_destroy: false }, { force_destroy: true }),
    rc('module.platform.module.kms.aws_kms_key.data', 'aws_kms_key', ['update'], { is_enabled: true }, { is_enabled: false }),
    rc('module.platform.module.secrets.aws_secretsmanager_secret.app', 'aws_secretsmanager_secret', ['update'], { recovery_window_in_days: 30 }, { recovery_window_in_days: 0 }),
  ));
  assert.equal(r.status, 1);
  assert.equal((r.stdout.match(/^BLOCKED/gm) || []).length, 3, r.stdout);
});

test('the Multi-AZ conversion passes and is listed for review with its values', () => {
  const r = run(plan(rc(RDS, 'aws_db_instance', ['update'], { multi_az: false, apply_immediately: false, tags_all: { a: '1' } }, { multi_az: true, apply_immediately: true, tags_all: { a: '2' } })));
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /REVIEW   update .*aws_db_instance\.this: apply_immediately: false -> true; multi_az: false -> true/);
  assert.doesNotMatch(r.stdout, /tags_all/);
});

test('a NAT route switch is listed for review, never blocked', () => {
  const r = run(plan(rc('module.platform.module.network.aws_route.app_nat[1]', 'aws_route', ['update'], { nat_gateway_id: 'nat-0' }, { nat_gateway_id: 'nat-1' })));
  assert.equal(r.status, 0);
  assert.match(r.stdout, /REVIEW   update .*aws_route\.app_nat\[1\]: nat_gateway_id: "nat-0" -> "nat-1"/);
});

test('secret values are never printed, even for a changed attribute on a protected resource', () => {
  const secret = 'S3cr3t-Valkey-Auth-Token-Value-0123456789';
  const p = plan(rc('module.platform.module.elasticache.aws_elasticache_replication_group.this', 'aws_elasticache_replication_group', ['update'],
    { auth_token: 'old-token-value-xyz', node_type: 'cache.t4g.micro' }, { auth_token: secret, node_type: 'cache.t4g.small' },
    { before_sensitive: { auth_token: true }, after_sensitive: { auth_token: true } }));
  const r = run(p);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /auth_token; node_type: "cache\.t4g\.micro" -> "cache\.t4g\.small"/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(secret));
  assert.doesNotMatch(r.stdout, /old-token-value-xyz/);
});

test('values unknown until apply are shown as such, and never trigger a weakening rule', () => {
  const r = run(plan(rc(RDS, 'aws_db_instance', ['update'], { deletion_protection: true, engine_version: '17.9' }, { deletion_protection: null, engine_version: null },
    { after_unknown: { deletion_protection: true, engine_version: true } })));
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /engine_version: "17\.9" -> \(known after apply\)/);
});

test('removing a resource from state with a `removed` block (forget) is reported, not blocked', () => {
  const r = run(plan(rc(RDS, 'aws_db_instance', ['forget'], {}, null)));
  assert.equal(r.status, 0);
  assert.match(r.stdout, /FORGET .*removed from Terraform state, NOT destroyed/);
});

test('report mode never fails the job but still lists what enforce mode would block', () => {
  const r = run(plan(rc(RDS, 'aws_db_instance', ['delete'], {}, null)), ['--mode', 'report']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /BLOCKED/);
});

test('log lines before the JSON document are tolerated', () => {
  const r = run(null, [], `[command]/usr/bin/terraform show -json tfplan\n${JSON.stringify(plan())}\n`);
  assert.equal(r.status, 0, r.stderr);
});

test('unreadable or empty input fails closed with exit code 2', () => {
  assert.equal(run(null, [], '').status, 2);
  assert.equal(run(null, [], 'Error: no plan file').status, 2);
  assert.equal(run(plan(), ['--mode', 'yolo']).status, 2);
});

test('the run summary gets a markdown table', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
  const summary = path.join(dir, 'summary.md');
  const r = run(plan(rc(RDS, 'aws_db_instance', ['delete'], {}, null)), ['--summary', summary]);
  assert.equal(r.status, 1);
  const md = fs.readFileSync(summary, 'utf8');
  assert.match(md, /### Destructive-change guard/);
  assert.match(md, /\| BLOCKED \| `module\.platform\.module\.rds\.aws_db_instance\.this` \| delete \|/);
});

test('protected-type coverage includes every data store and network anchor', () => {
  for (const t of ['aws_db_instance', 'aws_db_subnet_group', 'aws_rds_cluster', 'aws_elasticache_replication_group', 'aws_s3_bucket',
    'aws_s3_bucket_versioning', 'aws_kms_key', 'aws_backup_vault', 'aws_backup_vault_lock_configuration', 'aws_backup_logically_air_gapped_vault',
    'aws_secretsmanager_secret', 'aws_eip', 'aws_nat_gateway', 'aws_security_group', 'aws_subnet', 'aws_vpc', 'aws_lb', 'aws_ecs_service']) {
    assert.ok(isProtectedType(t), `${t} must be protected`);
  }
  for (const t of ['aws_ecs_task_definition', 'aws_cloudwatch_metric_alarm', 'aws_route', 'aws_iam_role']) {
    assert.ok(!isProtectedType(t), `${t} must not be blocked`);
  }
});

test('evaluate() is pure and parsePlanJson() rejects empty input', () => {
  assert.throws(() => parsePlanJson('  '), /empty input/);
  const res = evaluate(plan(rc(RDS, 'aws_db_instance', ['delete'], {}, null)), []);
  assert.equal(res.blocked.length, 1);
});

// ── Workflow wiring (.github/workflows/terraform.yml) ─────────────────────────────────────────────
function job(name, next) {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  const start = text.indexOf(`\n  ${name}:`);
  const end = next ? text.indexOf(`\n  ${next}:`, start + 1) : text.length;
  assert.ok(start >= 0 && end > start, `${name} job not found in terraform.yml`);
  return text.slice(start, end);
}

test('the static job runs this test', () => {
  assert.match(job('static', 'plan'), /node --test infra\/scripts\/tests\/tf-plan-guard\.test\.cjs/);
});

test('preview enforces the guard on the reviewed plan, with allow_destroy passed through env (no expression injection)', () => {
  const preview = job('preview', 'apply');
  assert.match(preview, /terraform show -json preview\.tfplan \| node "\$GITHUB_WORKSPACE\/infra\/scripts\/tf-plan-guard\.cjs" - --mode enforce --allow "\$ALLOW_DESTROY"/);
  assert.match(preview, /ALLOW_DESTROY: \$\{\{ inputs\.allow_destroy \}\}/);
});

test('apply re-checks the fresh plan BEFORE terraform apply', () => {
  const apply = job('apply');
  const guard = apply.indexOf('tf-plan-guard.cjs" - --mode enforce --allow "$ALLOW_DESTROY"');
  const applyCmd = apply.indexOf('terraform apply -input=false tfplan');
  assert.ok(guard > 0, 'apply job does not run the guard');
  assert.ok(applyCmd > guard, 'the guard must run before terraform apply');
  assert.match(apply, /ALLOW_DESTROY: \$\{\{ inputs\.allow_destroy \}\}/);
});

test('the read-only push / nightly plan runs the guard in report mode only', () => {
  assert.match(job('plan', 'preview'), /tf-plan-guard\.cjs" - --mode report/);
});

test('allow_destroy is an optional dispatch input that defaults to empty', () => {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  assert.match(text, /\n      allow_destroy:\n[\s\S]*?type: string\n[\s\S]*?required: false\n[\s\S]*?default: ""/);
});
