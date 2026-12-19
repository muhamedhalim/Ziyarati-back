'use strict';
// Offline guard for .github/workflows/staging-power.yml (staging best-practices audit 2026-12-10).
// GitHub's security-hardening guidance: expressions must not be expanded inside `run:` scripts (script injection);
// pass them through `env:`. The staging power switch runs with an OIDC role that can rebuild the staging stack, so
// it also must never persist the checkout token, must request only the permissions it uses, and start/stop must stay
// behind the protected environment. No network, no AWS.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
// Node built-ins only: the CI `static` job runs these tests without `npm install`.
const WORKFLOW = path.resolve(__dirname, '../../../.github/workflows/staging-power.yml');
const TEXT = fs.readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n');
const LINES = TEXT.split('\n');
const indent = (l) => l.length - l.trimStart().length;

/** Every `run:` script body: the inline value or the indented block below it. */
function runScripts() {
  const out = [];
  LINES.forEach((line, i) => {
    const m = /^(\s*)run:\s*(.*)$/.exec(line);
    if (!m) return;
    const body = [m[2]];
    for (let j = i + 1; j < LINES.length && (LINES[j].trim() === '' || indent(LINES[j]) > m[1].length); j++) body.push(LINES[j]);
    out.push({ line: i + 1, text: body.join('\n') });
  });
  return out;
}

/** The text of one top-level job (from `  <name>:` to the next job or end of file). */
function job(name) {
  const start = TEXT.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `job ${name} not found`);
  const next = TEXT.slice(start + 1).search(/\n  [a-z][\w-]*:\n/);
  return next < 0 ? TEXT.slice(start) : TEXT.slice(start, start + 1 + next);
}

test('no ${{ }} expression is expanded inside a run: script', () => {
  const scripts = runScripts();
  assert.ok(scripts.length >= 5, 'run: steps not found');
  for (const s of scripts) assert.ok(!s.text.includes('${{'), `line ${s.line}: move the expression into env:`);
});

test('every checkout drops the persisted token', () => {
  const checkouts = LINES.map((l, i) => [l, i]).filter(([l]) => /uses: actions\/checkout@/.test(l));
  assert.ok(checkouts.length >= 2, 'checkout steps not found');
  for (const [, i] of checkouts) {
    assert.match(LINES.slice(i + 1, i + 4).join('\n'), /persist-credentials: false/, `line ${i + 1}: set persist-credentials: false`);
  }
});

test('third-party actions are pinned to a full commit SHA', () => {
  const uses = LINES.filter((l) => /^\s*-?\s*uses:/.test(l));
  assert.ok(uses.length >= 6);
  for (const l of uses) assert.match(l, /@[0-9a-f]{40}(\s|$)/, `${l.trim()} is not SHA-pinned`);
});

test('workflow permissions are exactly contents: read + id-token: write, and no job widens them', () => {
  assert.match(TEXT, /\npermissions:\n  contents: read\n  id-token: write\n/);
  assert.equal((TEXT.match(/^\s*permissions:/gm) || []).length, 1, 'a job declares its own permissions');
});

test('manual start/stop runs only in the protected infra-staging environment', () => {
  assert.match(job('power'), /\n    environment: infra-staging\n/);
});

test('the power step re-validates the action against the allow-list', () => {
  assert.match(job('power'), /case "\$ACTION" in status\|start\|stop\|dns-sync\)/);
  assert.match(TEXT, /options: \[status, start, stop, dns-sync\]/);
});

test('dry run is the default for a manual run', () => {
  assert.match(TEXT, /dry_run:\n(?:\s+\w+:.*\n)*?\s+default: true\n/);
});

test('backend.hcl is only ever built from the staging state variables', () => {
  for (const name of ['power', 'guard']) {
    const j = job(name);
    assert.match(j, /TFSTATE_BUCKET: \$\{\{ vars\.STAGING_TFSTATE_BUCKET \}\}/, `${name}: bucket`);
    assert.match(j, /TFSTATE_KMS_KEY_ARN: \$\{\{ vars\.STAGING_TFSTATE_KMS_KEY_ARN \}\}/, `${name}: kms key`);
    assert.match(j, /working-directory: infra\/terraform\/environments\/staging\n/, `${name}: directory`);
  }
});

// specs/024 F05: without `terraform_version`, setup-terraform installs the newest release (1.17.x on 2026-12-18), which
// every root refuses (`required_version = "~> 1.16.4"`), so start/stop/guard failed at `terraform init`. Both jobs
// must pin the SAME version as terraform.yml's TF_VERSION, and that version must satisfy the staging root.
test('every setup-terraform step pins the version terraform.yml uses, and it satisfies the staging root', () => {
  const tfWorkflow = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/terraform.yml'), 'utf8');
  const expected = /\n  TF_VERSION: "(\d+\.\d+\.\d+)"/.exec(tfWorkflow);
  assert.ok(expected, 'TF_VERSION not found in terraform.yml');
  const steps = LINES.map((l, i) => [l, i]).filter(([l]) => /uses: hashicorp\/setup-terraform@/.test(l));
  assert.equal(steps.length, 2, 'expected one setup-terraform step in each job');
  for (const [, i] of steps) {
    const block = [];
    for (let j = i + 1; j < LINES.length && indent(LINES[j]) > indent(LINES[i]); j++) block.push(LINES[j]);
    const pinned = /terraform_version: "([^"]+)"/.exec(block.join('\n'));
    assert.ok(pinned, `line ${i + 1}: setup-terraform has no terraform_version`);
    assert.equal(pinned[1], expected[1], `line ${i + 1}: must equal terraform.yml TF_VERSION`);
  }
  const root = fs.readFileSync(path.resolve(__dirname, '../../terraform/environments/staging/main.tf'), 'utf8');
  const req = /required_version\s*=\s*"~>\s*(\d+)\.(\d+)\.(\d+)"/.exec(root);
  assert.ok(req, 'staging root required_version (~> x.y.z) not found');
  const [maj, min, pat] = expected[1].split('.').map(Number);
  assert.ok(maj === Number(req[1]) && min === Number(req[2]) && pat >= Number(req[3]), `${expected[1]} does not satisfy ~> ${req[1]}.${req[2]}.${req[3]}`);
});
