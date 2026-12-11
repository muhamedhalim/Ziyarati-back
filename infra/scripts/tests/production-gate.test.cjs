'use strict';
// Offline tests for infra/scripts/production-gate.cjs. No network, no AWS.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const gate = require('../production-gate.cjs');
const REPO = path.resolve(__dirname, '../../..');
const MANIFEST = path.join(REPO, 'compliance', 'production-gate.yaml');
const SCRIPT = path.resolve(__dirname, '../production-gate.cjs');

function realDoc() {
  return gate.parse(fs.readFileSync(MANIFEST, 'utf8'));
}
function clone(doc) {
  return JSON.parse(JSON.stringify(doc));
}
function item(doc, id) {
  return doc.items.find((i) => i.id === id);
}

test('the committed manifest is well formed and lists every required item', () => {
  assert.deepEqual(gate.validateStructure(realDoc()), []);
});

// The same manifest with one extra legal item that is NOT in the deferred list.
function withExtraLegal(doc, extra = {}) {
  const d = clone(doc);
  d.items.push({ id: 'new-legal-item', title: 'A new legal item', kind: 'legal', status: 'open', evidence: '', approved_by: '', date: '', ...extra });
  return d;
}

test('a satisfied non-deferred item without evidence, approver or date is refused', () => {
  const e = gate.enforce(withExtraLegal(realDoc(), { status: 'satisfied' }), { root: REPO }).join('\n');
  assert.match(e, /without evidence/);
  assert.match(e, /approved_by/);
  assert.match(e, /date is missing/);
});

const claim = (extra) => ({ status: 'satisfied', evidence: 'external: counsel opinion held in the contract repository, ref LO-1', approved_by: 'Owner', date: '2026-10-01', ...extra });
const errorsFor = (extra) => gate.enforce(withExtraLegal(realDoc(), claim(extra)), { root: REPO }).join('\n');

test('placeholders and template brackets are not evidence', () => {
  for (const evidence of ['TBD', 'n/a', 'pending', '<attach opinion>', 'external: <where>']) {
    assert.notEqual(errorsFor({ evidence }), '', `accepted ${evidence}`);
  }
});

test('a repo-path evidence must exist; an external reference must say where; no future date', () => {
  assert.equal(errorsFor({}), '');
  assert.match(errorsFor({ evidence: 'compliance/not-there.pdf' }), /evidence path does not exist/);
  assert.match(errorsFor({ evidence: 'external: yes' }), /evidence must be a repo path/);
  assert.match(errorsFor({ date: '2099-01-01' }), /in the future/);
});

test('a technical item cannot be hand-satisfied, and breaks when its test or CI step disappears', () => {
  const d = clone(realDoc());
  item(d, 'ai-minimiser-tests').status = 'satisfied';
  assert.match(gate.validateStructure(d).join('\n'), /ci_verified/);

  const gone = clone(realDoc());
  item(gone, 'ai-minimiser-tests').checks.push('src/modules/ai/minimization/deleted.spec.ts');
  assert.match(gate.enforce(gone, { root: REPO }).join('\n'), /check file is gone/);

  const noStep = clone(realDoc());
  item(noStep, 'log-scrubbing-tests').ci_steps = ['a command no workflow runs'];
  assert.match(gate.enforce(noStep, { root: REPO }).join('\n'), /no workflow runs/);
});

test('a removed or duplicated required item is refused', () => {
  const d = clone(realDoc());
  d.items = d.items.filter((i) => i.id !== 'scps-applied');
  assert.match(gate.validateStructure(d).join('\n'), /required item missing: scps-applied/);
  const dup = clone(realDoc());
  dup.items.push(clone(item(dup, 'scps-applied')));
  assert.match(gate.validateStructure(dup).join('\n'), /duplicate id/);
});

test('syntax outside the supported subset is an error, never skipped', () => {
  assert.throws(() => gate.parse('version: 1\nitems:\n  - id: a\n    status: [open]\n'), /quote the value/);
  assert.throws(() => gate.parse('version: 1\nitems:\n  - id: a\n\tstatus: open\n'), /tabs/);
  assert.throws(() => gate.parse('version: 1\nbogus line\n'), /not valid in the manifest subset/);
});

// Writes a document back to the manifest subset and runs the real CLI on it.
function runCli(mode, doc, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgate-'));
  const lines = [`version: ${doc.version}`, 'items:'];
  for (const it of doc.items) {
    lines.push(`  - id: ${it.id}`);
    for (const [k, v] of Object.entries(it)) {
      if (k === 'id') continue;
      if (Array.isArray(v)) {
        lines.push(`    ${k}:`);
        for (const x of v) lines.push(`      - ${JSON.stringify(x)}`);
      } else lines.push(`    ${k}: ${JSON.stringify(v)}`);
    }
  }
  const file = path.join(dir, 'm.yaml');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const r = spawnSync(process.execPath, [SCRIPT, mode, file], { cwd: REPO, encoding: 'utf8', env: { ...process.env, ...env } });
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}

// ── deferred legal / compliance items ────────────────────────────────────────
const DEFERRED_IDS = [
  'legal-hosting-approval',
  'transfer-inventory-complete',
  'dpa-critical-processors',
  'scc-or-alternative',
  'scps-applied',
  'restore-drill-record',
  'incident-response-runbook',
];
const TODAY = '2026-12-11';
const opts = { root: REPO, today: TODAY };
const META = ['deferred_until', 'deferred_owner', 'deferred_reason'];

// Fixture dates, so these tests do not depend on what the committed manifest says today.
function fixture(patch = {}) {
  const d = clone(realDoc());
  for (const id of DEFERRED_IDS) {
    Object.assign(item(d, id), {
      status: 'open', evidence: '', approved_by: '', date: '',
      deferred_until: '2027-05-10', deferred_owner: 'Owner', deferred_reason: 'accepted risk while the document is obtained',
      ...patch,
    });
  }
  return d;
}

function assertNonBlocking(doc, today = TODAY) {
  const r = gate.evaluate(doc, { root: REPO, today });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.deferred.map((i) => i.id).sort(), [...DEFERRED_IDS].sort(), 'all seven stay outstanding');
  assert.equal(r.report.filter((x) => x.class === 'deferred').length, 7);
  return r;
}

test('the deferred list is exactly the seven agreed items', () => {
  assert.deepEqual([...gate.DEFERRED_IDS].sort(), [...DEFERRED_IDS].sort());
});

test('committed manifest: the seven items are open, unevidenced and keep their deferral record', () => {
  const d = realDoc();
  for (const id of DEFERRED_IDS) {
    const it = item(d, id);
    assert.equal(it.status, 'open', id);
    assert.deepEqual([it.evidence, it.approved_by, it.date], ['', '', ''], id);
    for (const k of META) assert.ok(it[k], `${id} ${k}`);
    assert.equal(it.deferred_until, '2027-05-10', id);
  }
});

test('enforce: the seven open, unevidenced items do not block and stay visible as outstanding', () => {
  const r = assertNonBlocking(fixture());
  assert.equal(r.report.length, 10, 'every item is classified, none omitted');
  assert.ok(r.report.filter((x) => x.kind === 'technical').every((x) => x.class === 'blocking'));

  const cli = runCli('enforce', realDoc());
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal((cli.stdout.match(/::warning::production-gate: DEFERRED /g) || []).length, 7);
  assert.match(cli.stdout, /7 open legal\/compliance items outstanding/);
});

test('invalid deferred dates are configuration errors: validate fails, enforce warns and passes', () => {
  for (const deferred_until of ['2027-5-10', '10-05-2027', '2027/05/10', '2027-02-30', '2027-13-01', 'soon', '2099-01-01']) {
    const d = fixture({ deferred_until });
    assert.equal(gate.inspect(d, opts).config.length, 7, deferred_until);
    assert.deepEqual(gate.inspect(d, opts).integrity, [], deferred_until);
    assertNonBlocking(d);
    const validated = runCli('validate', d);
    assert.equal(validated.status, 1, deferred_until);
    assert.match(validated.stderr, /deferred_until/);
    const enforced = runCli('enforce', d);
    assert.equal(enforced.status, 0, enforced.stderr);
    assert.match(enforced.stdout, /CONFIGURATION ERROR/);
  }
});

test('a valid leap day is accepted', () => {
  assert.deepEqual(gate.validateStructure(fixture({ deferred_until: '2028-02-29' }), { root: REPO, today: '2027-12-01' }), []);
});

test('an expired review date does not block, and is not a validate error', () => {
  const d = fixture({ deferred_until: '2026-01-01' });
  const r = assertNonBlocking(d);
  assert.ok(r.report.some((x) => /has passed/.test(x.state)));
  assert.deepEqual(gate.validateStructure(d, opts), []);
  assert.equal(runCli('enforce', d).status, 0);
});

test('missing or terse deferral metadata does not turn an item into a blocker', () => {
  const d = fixture();
  for (const id of DEFERRED_IDS) for (const k of META) delete item(d, id)[k];
  assertNonBlocking(d);
  assert.equal(gate.inspect(d, opts).config.length, 21);
  assert.equal(runCli('validate', d).status, 1);
  assert.equal(runCli('enforce', d).status, 0);

  const terse = fixture({ deferred_reason: 'later' });
  assert.match(gate.validateStructure(terse, opts).join('\n'), /deferred_reason must explain/);
  assert.equal(runCli('enforce', terse).status, 0);
});

test('an unsupported "satisfied" claim is never accepted: validate fails, it stays outstanding', () => {
  const d = fixture({ status: 'satisfied' });
  const r = assertNonBlocking(d);
  assert.ok(r.report.filter((x) => x.class === 'deferred').every((x) => /NOT satisfied/.test(x.state)));
  const validated = runCli('validate', d);
  assert.equal(validated.status, 1);
  assert.match(validated.stderr, /satisfied without evidence/);
});

test('the environment variable has no effect, whatever its value', () => {
  for (const v of [undefined, '', 'true', 'false', 'yes']) {
    const env = v === undefined ? {} : { PRODUCTION_GATE_ALLOW_DEFERRALS: v };
    const r = runCli('enforce', realDoc(), env);
    assert.equal(r.status, 0, `${v}: ${r.stderr}`);
  }
});

test('genuine technical failures still block deployment', () => {
  const gone = fixture();
  item(gone, 'ai-minimiser-tests').checks.push('src/modules/ai/minimization/deleted.spec.ts');
  const noStep = fixture();
  item(noStep, 'log-scrubbing-tests').ci_steps = ['a command no workflow runs'];
  const handSet = fixture();
  item(handSet, 'ai-minimiser-tests').status = 'satisfied';
  const deferredTech = fixture();
  Object.assign(item(deferredTech, 'ai-minimiser-tests'), { deferred_until: '2027-05-10', deferred_owner: 'x', deferred_reason: 'skip the tests for now please' });
  const removed = fixture();
  removed.items = removed.items.filter((i) => i.id !== 'data-boundary-terraform-tests');
  const relabelled = fixture();
  item(relabelled, 'scps-applied').kind = 'technical';
  for (const [d, message] of [
    [gone, /check file is gone/],
    [noStep, /no workflow runs/],
    [handSet, /ci_verified/],
    [deferredTech, /technical item can never be deferred/],
    [removed, /required item missing/],
    [relabelled, /can never be deferred/],
  ]) {
    const r = runCli('enforce', d);
    assert.equal(r.status, 1, String(message));
    assert.match(r.stderr, message);
  }
});

test('a legal item outside the deferred list still blocks, and cannot defer itself in the manifest', () => {
  const open = runCli('enforce', withExtraLegal(fixture()));
  assert.equal(open.status, 1);
  assert.match(open.stderr, /new-legal-item: status is "open"/);

  const selfDeferred = withExtraLegal(fixture(), { deferred_until: '2027-05-10', deferred_owner: 'x', deferred_reason: 'please let this one through as well' });
  const r = runCli('enforce', selfDeferred);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not in the deferred list/);
});

test('CLI: validate and enforce exit 0 on a fixture; an unreadable manifest fails enforce', () => {
  assert.equal(runCli('enforce', fixture()).status, 0);
  const bad = fixture();
  bad.version = '2';
  assert.equal(runCli('enforce', bad).status, 1);
  assert.equal(runCli('validate', bad).status, 1);
});

// ── workflows ────────────────────────────────────────────────────────────────
function steps(file) {
  const text = fs.readFileSync(path.join(REPO, '.github/workflows', file), 'utf8').replace(/\r\n/g, '\n');
  return { text, steps: text.split(/\n(?= {6}- )/) };
}

test('no workflow silently skips the technical production checks', () => {
  const enforcing = [];
  for (const file of fs.readdirSync(path.join(REPO, '.github/workflows'))) {
    const wf = steps(file);
    assert.doesNotMatch(wf.text, /PRODUCTION_GATE_ALLOW_DEFERRALS/, file);
    for (const s of wf.steps.filter((x) => /production-gate\.cjs enforce/.test(x))) {
      assert.doesNotMatch(s, /continue-on-error|\|\||set \+e/, file);
      assert.match(s, /^ {8}run: node infra\/scripts\/production-gate\.cjs enforce$/m, file);
      enforcing.push([file, (/^ {8}if: (.+)$/m.exec(s) || [])[1] || 'always']);
    }
  }
  assert.deepEqual(enforcing.sort(), [
    ['deploy-aws.yml', "${{ inputs.image_tag == '' }}"], // skipped only for a rollback
    ['terraform.yml', 'always'], // preview
    ['terraform.yml', 'always'], // apply
  ]);
});
