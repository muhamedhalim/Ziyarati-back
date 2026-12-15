#!/usr/bin/env node
/**
 * Destructive-change guard for Terraform plans (P0-2, infrastructure readiness review 2026-12-14).
 *
 *   terraform show -json tfplan | node infra/scripts/tf-plan-guard.cjs - [--mode enforce|report]
 *                                     [--allow "<address>,<address>"] [--summary "$GITHUB_STEP_SUMMARY"]
 *   node infra/scripts/tf-plan-guard.cjs plan.json ...
 *
 * BLOCKS (exit 1 in enforce mode) a plan that would:
 *   - delete or replace a protected resource: databases, caches, buckets, keys, backup vaults and
 *     plans, secrets, load balancer, WAF, ECR, ECS cluster/service, VPC, subnets, security groups,
 *     NAT gateways and their Elastic IPs (partners allow-list those IPs), the GitHub OIDC provider,
 *     CloudTrail and log groups;
 *   - weaken a deletion safeguard in place: RDS deletion protection off, final snapshot skipped,
 *     backup retention shortened or 0, automated backups deleted with the instance, S3 force_destroy
 *     on, ALB deletion protection off, KMS key disabled, Valkey snapshots off, secret recovery
 *     window 0, ECR force_delete on, AWS Backup retention or vault-lock minimum shortened;
 *   - switch a security setting off in place (readiness finalization 2026-12-15): RDS made public or
 *     unencrypted, rds.force_ssl off, Multi-AZ / automatic failover off, Valkey encryption off, S3
 *     Block Public Access off (bucket or account), versioning suspended, bucket encryption moved off
 *     KMS, KMS key rotation off, CloudTrail logging / multi-region / log validation off, GuardDuty
 *     off, EBS default encryption off, ECR tags made mutable, an HTTPS listener moved to plain HTTP,
 *     log retention shortened;
 * unless the exact resource address is listed in --allow (the reviewed `allow_destroy` workflow input).
 *
 * LISTS high-impact in-place updates (Multi-AZ, instance class, storage, engine version, NAT routes,
 * IAM roles and policies, ...) so the reviewer sees them first. It never blocks on those.
 *
 * Prints addresses, actions and attribute NAMES. Values are printed only for a short list of
 * non-secret attributes, and never when Terraform marks them sensitive. A plan JSON holds secret
 * values in clear text, so read it from stdin (`-`) rather than writing it to disk.
 *
 * Exit codes: 0 pass (or report mode), 1 blocked, 2 usage error or unreadable plan.
 * Offline test: infra/scripts/tests/tf-plan-guard.test.cjs
 */
'use strict';
const fs = require('node:fs');

const PROTECTED_TYPES = new Set([
  'aws_db_instance',
  'aws_db_subnet_group',
  'aws_db_parameter_group',
  'aws_db_option_group',
  'aws_kms_key',
  'aws_kms_alias',
  'aws_kms_replica_key',
  'aws_backup_plan',
  'aws_backup_selection',
  'aws_backup_logically_air_gapped_vault',
  'aws_secretsmanager_secret',
  'aws_lb',
  'aws_lb_listener',
  'aws_wafv2_web_acl',
  'aws_wafv2_web_acl_association',
  'aws_ecr_repository',
  'aws_ecs_cluster',
  'aws_ecs_service',
  'aws_eip',
  'aws_nat_gateway',
  'aws_internet_gateway',
  'aws_vpc',
  'aws_subnet',
  'aws_security_group',
  'aws_iam_openid_connect_provider',
  'aws_cloudtrail',
  'aws_cloudwatch_log_group',
  // Account-level detective and preventive controls (org-guardrails / security baseline).
  'aws_guardduty_detector',
  'aws_securityhub_account',
  'aws_config_configuration_recorder',
  'aws_accessanalyzer_analyzer',
  'aws_ebs_encryption_by_default',
  'aws_s3_account_public_access_block',
]);
const PROTECTED_PREFIXES = ['aws_rds_', 'aws_elasticache_', 'aws_s3_bucket', 'aws_backup_vault'];

// Updates on these types are listed (never blocked) in addition to updates on protected types.
const HIGH_IMPACT_TYPES = new Set([
  'aws_route',
  'aws_route_table',
  'aws_iam_role',
  'aws_iam_policy',
  'aws_iam_role_policy',
  'aws_iam_role_policy_attachment',
  'aws_appautoscaling_target',
]);

// Booleans arrive as true/false, but a few provider attributes are strings ("true").
const on = (v) => v === true || v === 'true';
const off = (v) => v === false || v === 'false' || v === undefined || v === null;
const turnedOff = (b, a) => on(b) && off(a);
const turnedOn = (b, a) => !on(b) && on(a);
const shortened = (b, a) => Number(b) > 0 && Number(a) < Number(b);
// First element of a nested block list (`versioning_configuration[0]`); sets arrive as arrays too.
const first = (v) => (Array.isArray(v) ? v[0] : v) || {};
const param = (name) => (obj) => {
  const p = (obj && Array.isArray(obj.parameter) ? obj.parameter : []).find((x) => x && x.name === name);
  return p ? String(p.value) : undefined;
};
// Shortest retention any backup rule (or its copy action) keeps a recovery point.
const minBackupDays = (obj) => {
  const days = [];
  for (const rule of (obj && obj.rule) || []) {
    const life = first(rule.lifecycle);
    if (Number(life.delete_after) > 0) days.push(Number(life.delete_after));
    for (const copy of rule.copy_action || []) {
      const cl = first(copy.lifecycle);
      if (Number(cl.delete_after) > 0) days.push(Number(cl.delete_after));
    }
  }
  return days.length ? Math.min(...days) : undefined;
};

// In-place changes that remove a safety net or switch a security control off. Blocked like a delete.
// `attr` is the top-level attribute (shown, and checked for "known after apply"); `read` extracts the
// nested value when the setting lives inside a block. Values are never printed by these rules.
const PUBLIC_ACCESS_FLAGS = ['block_public_acls', 'block_public_policy', 'ignore_public_acls', 'restrict_public_buckets'];
const WEAKENING_UPDATES = [
  { type: 'aws_db_instance', attr: 'deletion_protection', weakens: (b, a) => b === true && a === false, why: 'turns RDS deletion protection off' },
  { type: 'aws_db_instance', attr: 'skip_final_snapshot', weakens: (b, a) => b === false && a === true, why: 'skips the final snapshot on delete' },
  { type: 'aws_db_instance', attr: 'backup_retention_period', weakens: (b, a) => Number(b) > 0 && Number(a) === 0, why: 'turns automated backups and point-in-time recovery off' },
  { type: 'aws_db_instance', attr: 'backup_retention_period', weakens: (b, a) => Number(a) > 0 && shortened(b, a), why: 'shortens the automated-backup / point-in-time recovery window' },
  { type: 'aws_db_instance', attr: 'publicly_accessible', weakens: turnedOn, why: 'makes the database reachable from the internet' },
  { type: 'aws_db_instance', attr: 'storage_encrypted', weakens: turnedOff, why: 'turns storage encryption off' },
  { type: 'aws_db_instance', attr: 'multi_az', weakens: turnedOff, why: 'turns Multi-AZ off (no standby)' },
  { type: 'aws_db_parameter_group', attr: 'parameter', read: param('rds.force_ssl'), weakens: (b, a) => b === '1' && a !== '1', why: 'stops forcing TLS on database connections (rds.force_ssl)' },
  { type: 'aws_db_instance', attr: 'delete_automated_backups', weakens: (b, a) => b === false && a === true, why: 'deletes the automated backups together with the instance' },
  { type: 'aws_rds_cluster', attr: 'deletion_protection', weakens: (b, a) => b === true && a === false, why: 'turns cluster deletion protection off' },
  { type: 'aws_rds_cluster', attr: 'skip_final_snapshot', weakens: (b, a) => b === false && a === true, why: 'skips the final snapshot on delete' },
  { type: 'aws_lb', attr: 'enable_deletion_protection', weakens: (b, a) => b === true && a === false, why: 'turns load balancer deletion protection off' },
  { type: 'aws_s3_bucket', attr: 'force_destroy', weakens: (b, a) => b !== true && a === true, why: 'lets Terraform empty and delete the bucket' },
  { type: 'aws_kms_key', attr: 'is_enabled', weakens: (b, a) => b === true && a === false, why: 'disables the KMS key (everything it encrypts becomes unreadable)' },
  { type: 'aws_elasticache_replication_group', attr: 'snapshot_retention_limit', weakens: (b, a) => Number(b) > 0 && Number(a) === 0, why: 'turns Valkey snapshots off' },
  { type: 'aws_secretsmanager_secret', attr: 'recovery_window_in_days', weakens: (b, a) => Number(b) > 0 && Number(a) === 0, why: 'makes secret deletion immediate (no recovery window)' },
  { type: 'aws_ecr_repository', attr: 'force_delete', weakens: (b, a) => b !== true && a === true, why: 'lets Terraform delete the repository with its images' },
  { type: 'aws_ecr_repository', attr: 'image_tag_mutability', weakens: (b, a) => String(b).startsWith('IMMUTABLE') && !String(a).startsWith('IMMUTABLE'), why: 'makes image tags mutable (a deployed SHA tag could be overwritten)' },
  { type: 'aws_kms_key', attr: 'enable_key_rotation', weakens: turnedOff, why: 'turns KMS key rotation off' },
  { type: 'aws_elasticache_replication_group', attr: 'transit_encryption_enabled', weakens: turnedOff, why: 'turns Valkey encryption in transit off' },
  { type: 'aws_elasticache_replication_group', attr: 'at_rest_encryption_enabled', weakens: turnedOff, why: 'turns Valkey encryption at rest off' },
  { type: 'aws_elasticache_replication_group', attr: 'automatic_failover_enabled', weakens: turnedOff, why: 'turns Valkey automatic failover off' },
  { type: 'aws_elasticache_replication_group', attr: 'multi_az_enabled', weakens: turnedOff, why: 'turns Valkey Multi-AZ off' },
  ...PUBLIC_ACCESS_FLAGS.map((flag) => ({ type: 'aws_s3_bucket_public_access_block', attr: flag, weakens: turnedOff, why: `turns S3 Block Public Access off for the bucket (${flag})` })),
  ...PUBLIC_ACCESS_FLAGS.map((flag) => ({ type: 'aws_s3_account_public_access_block', attr: flag, weakens: turnedOff, why: `turns S3 Block Public Access off for the whole account (${flag})` })),
  { type: 'aws_s3_bucket_versioning', attr: 'versioning_configuration', read: (o) => first(o && o.versioning_configuration).status, weakens: (b, a) => b === 'Enabled' && a !== 'Enabled', why: 'suspends bucket versioning (overwritten or deleted objects become unrecoverable)' },
  { type: 'aws_s3_bucket_server_side_encryption_configuration', attr: 'rule', read: (o) => first(first(o && o.rule).apply_server_side_encryption_by_default).sse_algorithm, weakens: (b, a) => String(b).startsWith('aws:kms') && !String(a).startsWith('aws:kms'), why: 'moves bucket encryption off the customer-managed KMS key' },
  { type: 'aws_cloudtrail', attr: 'enable_logging', weakens: turnedOff, why: 'stops CloudTrail logging' },
  { type: 'aws_cloudtrail', attr: 'is_multi_region_trail', weakens: turnedOff, why: 'limits CloudTrail to one region' },
  { type: 'aws_cloudtrail', attr: 'enable_log_file_validation', weakens: turnedOff, why: 'turns CloudTrail log-file integrity validation off' },
  { type: 'aws_guardduty_detector', attr: 'enable', weakens: turnedOff, why: 'turns GuardDuty off' },
  { type: 'aws_ebs_encryption_by_default', attr: 'enabled', weakens: turnedOff, why: 'turns default EBS encryption off' },
  { type: 'aws_lb_listener', attr: 'protocol', weakens: (b, a) => b === 'HTTPS' && a !== 'HTTPS', why: 'moves an HTTPS listener to plain HTTP' },
  { type: 'aws_backup_plan', attr: 'rule', read: minBackupDays, weakens: shortened, why: 'shortens how long AWS Backup keeps recovery points' },
  { type: 'aws_backup_vault_lock_configuration', attr: 'min_retention_days', weakens: shortened, why: 'shortens the vault-lock minimum retention' },
  { type: 'aws_cloudwatch_log_group', attr: 'retention_in_days', weakens: (b, a) => Number(a) > 0 && shortened(b, a), why: 'shortens log retention (audit evidence expires sooner)' },
];

// Attributes whose before/after values are safe to print (never secrets). Anything else: name only.
const VALUE_SAFE = new Set([
  'multi_az', 'instance_class', 'allocated_storage', 'max_allocated_storage', 'storage_type', 'iops',
  'storage_throughput', 'engine_version', 'apply_immediately', 'backup_retention_period', 'backup_window',
  'maintenance_window', 'deletion_protection', 'skip_final_snapshot', 'delete_automated_backups',
  'publicly_accessible', 'availability_zone', 'ca_cert_identifier', 'performance_insights_enabled',
  'node_type', 'num_cache_clusters', 'automatic_failover_enabled', 'multi_az_enabled',
  'snapshot_retention_limit', 'enable_deletion_protection', 'force_destroy', 'force_delete', 'is_enabled',
  'deletion_window_in_days', 'recovery_window_in_days', 'desired_count', 'nat_gateway_id', 'schedule',
  'enable_key_rotation', 'transit_encryption_enabled', 'at_rest_encryption_enabled', 'storage_encrypted',
  'image_tag_mutability', 'enable_logging', 'is_multi_region_trail', 'enable_log_file_validation', 'enable',
  'ssl_policy', 'protocol', 'min_retention_days', 'retention_in_days', 'block_public_acls', 'block_public_policy',
  'ignore_public_acls', 'restrict_public_buckets',
]);
// Noise: mirrors `tags`, changes whenever default_tags change.
const IGNORED_ATTRS = new Set(['tags_all']);

function isProtectedType(type) {
  return PROTECTED_TYPES.has(type) || PROTECTED_PREFIXES.some((p) => type.startsWith(p));
}

function parseArgs(argv) {
  const out = { file: '-', mode: 'enforce', allow: [], summary: null };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') out.mode = argv[++i];
    else if (a === '--allow') out.allow = splitList(argv[++i]);
    else if (a === '--summary') out.summary = argv[++i];
    else rest.push(a);
  }
  if (rest.length > 1) throw new Error(`expected one plan file (or -), got: ${rest.join(' ')}`);
  if (rest.length === 1) out.file = rest[0];
  if (!['enforce', 'report'].includes(out.mode)) throw new Error(`--mode must be enforce or report, got '${out.mode}'`);
  return out;
}

function splitList(value) {
  return String(value || '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Parses `terraform show -json` output. Tolerates log lines before the JSON document. */
function parsePlanJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('empty input: expected the output of `terraform show -json <planfile>`');
  try {
    return JSON.parse(trimmed);
  } catch (first) {
    const start = trimmed.search(/^\{/m);
    if (start > 0) return JSON.parse(trimmed.slice(start));
    throw first;
  }
}

function kindOf(actions) {
  const a = (actions || []).join(',');
  if (a === 'delete,create' || a === 'create,delete') return 'replace';
  if (a === 'delete') return 'delete';
  if (a === 'update') return 'update';
  if (a === 'forget') return 'forget';
  if (a === 'create') return 'create';
  return a || 'no-op';
}

function isSensitive(change, attr) {
  const flag = (m) => m && typeof m === 'object' && !Array.isArray(m) && m[attr];
  return Boolean(flag(change.before_sensitive) || flag(change.after_sensitive));
}

function isUnknown(change, attr) {
  const u = change.after_unknown;
  return Boolean(u && typeof u === 'object' && u[attr]);
}

/** Top-level attribute names whose value changes (or becomes unknown) in an update. */
function changedAttributes(change) {
  const before = (change.before && typeof change.before === 'object') ? change.before : {};
  const after = (change.after && typeof change.after === 'object') ? change.after : {};
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const out = [];
  for (const name of [...names].sort()) {
    if (IGNORED_ATTRS.has(name)) continue;
    if (isUnknown(change, name) || JSON.stringify(before[name]) !== JSON.stringify(after[name])) out.push(name);
  }
  return out;
}

function describeAttr(change, name) {
  if (!VALUE_SAFE.has(name) || isSensitive(change, name)) return name;
  const show = (v) => (v === undefined ? 'unset' : JSON.stringify(v));
  const before = change.before && typeof change.before === 'object' ? change.before[name] : undefined;
  const after = isUnknown(change, name) ? '(known after apply)' : show(change.after && change.after[name]);
  return `${name}: ${show(before)} -> ${after}`;
}

function replacePaths(change) {
  return (change.replace_paths || []).map((p) => (Array.isArray(p) ? p.join('.') : String(p))).filter(Boolean);
}

/** Classifies every resource change. Pure: no I/O. */
function evaluate(plan, allowList) {
  const allow = new Set(allowList || []);
  const result = { blocked: [], allowed: [], highImpact: [], forgotten: [], unusedAllow: [] };
  const matched = new Set();
  for (const rc of plan.resource_changes || []) {
    const change = rc.change || {};
    const kind = kindOf(change.actions);
    const type = rc.type || '';
    const address = rc.address || `${type}.${rc.name}`;
    if (kind === 'forget') {
      result.forgotten.push({ address, type });
      continue;
    }
    const findings = [];
    if ((kind === 'delete' || kind === 'replace') && isProtectedType(type)) {
      const paths = replacePaths(change);
      const reason = rc.action_reason ? ` (${rc.action_reason}${paths.length ? `; forced by ${paths.join(', ')}` : ''})` : (paths.length ? ` (forced by ${paths.join(', ')})` : '');
      findings.push(`${kind}${reason}`);
    }
    if (kind === 'update') {
      for (const rule of WEAKENING_UPDATES) {
        if (rule.type !== type) continue;
        const pick = (obj) => (rule.read ? rule.read(obj || {}) : (obj ? obj[rule.attr] : undefined));
        const before = pick(change.before);
        const after = pick(change.after);
        if (!isUnknown(change, rule.attr) && rule.weakens(before, after)) findings.push(`update ${rule.why} (${rule.attr})`);
      }
    }
    if (findings.length) {
      const item = { address, type, kind, findings };
      if (allow.has(address)) {
        matched.add(address);
        result.allowed.push(item);
      } else {
        result.blocked.push(item);
      }
      continue;
    }
    const highImpactType = isProtectedType(type) || HIGH_IMPACT_TYPES.has(type);
    if (highImpactType && (kind === 'update' || ((kind === 'delete' || kind === 'replace') && HIGH_IMPACT_TYPES.has(type)))) {
      const attrs = kind === 'update' ? changedAttributes(change).map((n) => describeAttr(change, n)) : [];
      result.highImpact.push({ address, type, kind, attrs });
    }
  }
  result.unusedAllow = [...allow].filter((a) => !matched.has(a));
  return result;
}

function renderText(result, mode) {
  const lines = [];
  lines.push(`tf-plan-guard (${mode}): ${result.blocked.length} blocked, ${result.allowed.length} allowed by allow_destroy, ${result.highImpact.length} high-impact change(s), ${result.forgotten.length} removed from state only`);
  for (const b of result.blocked) lines.push(`BLOCKED  ${b.address}: ${b.findings.join('; ')}`);
  for (const a of result.allowed) lines.push(`ALLOWED  ${a.address}: ${a.findings.join('; ')} (listed in allow_destroy)`);
  for (const h of result.highImpact) lines.push(`REVIEW   ${h.kind} ${h.address}${h.attrs.length ? `: ${h.attrs.join('; ')}` : ''}`);
  for (const f of result.forgotten) lines.push(`FORGET   ${f.address}: removed from Terraform state, NOT destroyed`);
  for (const u of result.unusedAllow) lines.push(`WARNING  allow_destroy entry matched nothing in this plan: ${u}`);
  if (result.blocked.length) {
    lines.push('');
    lines.push('A protected resource would be deleted or replaced, or a deletion safeguard weakened.');
    lines.push('Do not apply. If the change is intended and reviewed, re-run with the exact addresses in the');
    lines.push('`allow_destroy` input (infra/docs/APPLY-LOG.md, "destructive-change guard").');
  }
  return lines.join('\n');
}

function renderMarkdown(result, mode) {
  const out = ['### Destructive-change guard'];
  out.push(`Mode \`${mode}\`: **${result.blocked.length} blocked**, ${result.allowed.length} allowed by \`allow_destroy\`, ${result.highImpact.length} high-impact change(s), ${result.forgotten.length} removed from state only.`);
  const rows = [
    ...result.blocked.map((b) => `| BLOCKED | \`${b.address}\` | ${b.findings.join('; ')} |`),
    ...result.allowed.map((a) => `| allowed | \`${a.address}\` | ${a.findings.join('; ')} |`),
    ...result.highImpact.map((h) => `| review | \`${h.address}\` | ${h.kind}${h.attrs.length ? `: ${h.attrs.join('; ')}` : ''} |`),
    ...result.forgotten.map((f) => `| forget | \`${f.address}\` | removed from state, not destroyed |`),
  ];
  if (rows.length) out.push('', '| Result | Address | Why |', '|---|---|---|', ...rows);
  for (const u of result.unusedAllow) out.push('', `> allow_destroy entry matched nothing: \`${u}\``);
  return `${out.join('\n')}\n\n`;
}

function main(argv, stdinText) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`tf-plan-guard: ${err.message}\n`);
    return 2;
  }
  let plan;
  try {
    const text = opts.file === '-' ? stdinText() : fs.readFileSync(opts.file, 'utf8');
    plan = parsePlanJson(text);
  } catch (err) {
    process.stderr.write(`tf-plan-guard: cannot read the plan JSON: ${String(err.message || err).split('\n')[0]}\n`);
    return 2;
  }
  const result = evaluate(plan, opts.allow);
  process.stdout.write(`${renderText(result, opts.mode)}\n`);
  if (opts.summary) {
    try {
      fs.appendFileSync(opts.summary, renderMarkdown(result, opts.mode));
    } catch (err) {
      process.stderr.write(`tf-plan-guard: could not write the summary: ${err.message}\n`);
    }
  }
  if (opts.mode === 'enforce' && result.blocked.length) return 1;
  return 0;
}

module.exports = { evaluate, parsePlanJson, parseArgs, isProtectedType, changedAttributes, renderText, renderMarkdown };
if (require.main === module) {
  // exitCode (not process.exit) lets piped stdout flush before the process ends.
  process.exitCode = main(process.argv.slice(2), () => fs.readFileSync(0, 'utf8'));
}
