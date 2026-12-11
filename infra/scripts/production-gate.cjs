#!/usr/bin/env node
// Production-readiness gate (residency plan section 16).
//
//   node infra/scripts/production-gate.cjs validate   PR / push check: the manifest is well formed
//   node infra/scripts/production-gate.cjs enforce    before a production deploy / apply
//
// Three classes of item:
//   * Technical blockers (`technical`). NEVER satisfied by a hand-written status: they name the
//     test files that prove them and the workflow commands that run them; the script fails when a
//     named file is gone or a named command is no longer in a workflow, so deleting a test or a CI
//     step breaks the gate. That the tests PASSED is established by the CI jobs the production jobs
//     depend on (`needs:`), not by this script.
//   * Deferred legal / compliance items (DEFERRED_IDS below). Tracked and reported on every run;
//     they NEVER fail `enforce`, whatever their state: open, past `deferred_until`, missing or
//     broken metadata, or an unsupported "satisfied" claim. They are never counted as satisfied
//     unless the evidence checks pass. `validate` reports every such defect as an error.
//   * Any other `legal` / `document` item blocks `enforce` until it is satisfied with evidence.
//     It cannot be deferred through the manifest: adding an id to DEFERRED_IDS is a code review.
//
// No environment variable changes any of this.
//
// Manifest integrity (version, ids, required items, kinds, technical item shape) blocks both modes:
// without it the technical checks cannot be trusted.
//
// What this does and does not prove
//   * A `legal` / `document` item is satisfied only by a human entry (evidence,
//     approver, date). The script cannot read a counsel opinion or a signed DPA;
//     it refuses an EMPTY or placeholder entry and a repo path that does not
//     exist. The reviewed pull request and the GitHub Environment's required
//     reviewers remain the control over whether the entry is true.
//   * Passing `enforce` is NOT a statement of PDPL or any other legal compliance.
//
// Metadata of an open deferred item (checked by `validate`, warned about by `enforce`)
//       deferred_until:  "YYYY-MM-DD"   review date, at most MAX_DEFERRAL_DAYS ahead
//       deferred_owner:  "<person>"     who must close it ("UNASSIGNED" is allowed, and warned about)
//       deferred_reason: "<why>"        at least 20 characters
//
// The manifest uses a deliberately small YAML subset so this file needs no
// dependency (it runs in jobs that never ran `npm ci`). Anything outside the
// subset is an error, never silently skipped.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REQUIRED_IDS = [
  'legal-hosting-approval',
  'transfer-inventory-complete',
  'dpa-critical-processors',
  'scc-or-alternative',
  'ai-minimiser-tests',
  'log-scrubbing-tests',
  'data-boundary-terraform-tests',
  'scps-applied',
  'restore-drill-record',
  'incident-response-runbook',
];
// Owner-accepted deferrals: tracked and reported, never a deployment blocker.
const DEFERRED_IDS = [
  'legal-hosting-approval',
  'transfer-inventory-complete',
  'dpa-critical-processors',
  'scc-or-alternative',
  'scps-applied',
  'restore-drill-record',
  'incident-response-runbook',
];
const KINDS = ['legal', 'document', 'technical'];
const HUMAN_STATUSES = ['open', 'satisfied'];
const DEFERRAL_KEYS = ['deferred_until', 'deferred_owner', 'deferred_reason'];
const MAX_DEFERRAL_DAYS = 180;
const PLACEHOLDER = /^(tbd|todo|n\/?a|none|pending|unknown|-+|\?+)$/i;

// ── restricted YAML subset ───────────────────────────────────────────────────
function scalar(raw, lineNo) {
  const v = raw.trim();
  if (v === '') return '';
  if (v.startsWith('"')) {
    if (!/^"([^"\\]|\\.)*"$/.test(v)) throw new Error(`line ${lineNo}: unterminated or malformed string`);
    return JSON.parse(v);
  }
  if (v.startsWith("'")) {
    if (!/^'[^']*'$/.test(v)) throw new Error(`line ${lineNo}: unterminated or malformed string`);
    return v.slice(1, -1);
  }
  if (/[#{}\[\]&*!|>%@`]/.test(v)) {
    throw new Error(`line ${lineNo}: quote the value (unsupported YAML syntax): ${v}`);
  }
  return v;
}

function parse(text) {
  const doc = { items: [] };
  let item = null;
  let listKey = null;
  let inItems = false;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  lines.forEach((line, i) => {
    const n = i + 1;
    if (line.trim() === '' || line.trim().startsWith('#')) return;
    if (/\t/.test(line)) throw new Error(`line ${n}: tabs are not allowed`);
    let m;
    if ((m = /^version:\s*(.+)$/.exec(line))) {
      doc.version = scalar(m[1], n);
      inItems = false;
    } else if (/^items:\s*$/.test(line)) {
      inItems = true;
    } else if (inItems && (m = /^ {2}- ([a-z_]+):(.*)$/.exec(line))) {
      item = {};
      doc.items.push(item);
      item[m[1]] = scalar(m[2], n);
      listKey = null;
    } else if (inItems && item && (m = /^ {4}([a-z_]+):(.*)$/.exec(line))) {
      if (m[2].trim() === '') {
        item[m[1]] = [];
        listKey = m[1];
      } else {
        item[m[1]] = scalar(m[2], n);
        listKey = null;
      }
    } else if (inItems && item && listKey && (m = /^ {6}- (.+)$/.exec(line))) {
      item[listKey].push(scalar(m[1], n));
    } else {
      throw new Error(`line ${n}: not valid in the manifest subset: ${line.trim()}`);
    }
  });
  return doc;
}

// ── structure ────────────────────────────────────────────────────────────────
function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function hasDeferral(it) {
  return DEFERRAL_KEYS.some((k) => it[k] !== undefined && String(it[k]).trim() !== '');
}

// Shape of a deferral only. A review date in the past is not an error: it is reported by `enforce`
// and does not turn pull requests red.
function deferralShapeErrors(it, today) {
  const where = `item ${it.id}`;
  const errors = [];
  for (const k of DEFERRAL_KEYS) {
    if (typeof it[k] !== 'string' || it[k].trim() === '') errors.push(`${where}: ${k} is required on an open deferred item`);
  }
  if (typeof it.deferred_until === 'string' && it.deferred_until.trim() !== '') {
    if (!isRealDate(it.deferred_until)) errors.push(`${where}: deferred_until must be a real YYYY-MM-DD (got "${it.deferred_until}")`);
    else if (it.deferred_until > addDays(today, MAX_DEFERRAL_DAYS)) {
      errors.push(`${where}: deferred_until ${it.deferred_until} is more than ${MAX_DEFERRAL_DAYS} days away (an open-ended deferral is not allowed)`);
    }
  }
  if (typeof it.deferred_reason === 'string' && it.deferred_reason.trim() !== '' && it.deferred_reason.trim().length < 20) {
    errors.push(`${where}: deferred_reason must explain the deferral (20+ characters)`);
  }
  return errors;
}

// What is wrong with a "satisfied" claim on a legal / document item.
function evidenceErrors(it, { root, today }) {
  const where = `item ${it.id}`;
  const errors = [];
  const ev = String(it.evidence || '').trim();
  if (!ev) errors.push(`${where}: satisfied without evidence`);
  else if (PLACEHOLDER.test(ev) || /[<>]/.test(ev)) errors.push(`${where}: evidence is a placeholder: ${ev}`);
  else if (repoPathLike(ev)) {
    if (!fs.existsSync(path.join(root, ev))) errors.push(`${where}: evidence path does not exist: ${ev}`);
  } else if (!/^external:\s*\S.{9,}$/.test(ev)) {
    errors.push(`${where}: evidence must be a repo path, or "external: <where the document is kept>" (10+ characters)`);
  }
  const by = String(it.approved_by || '').trim();
  if (!by || PLACEHOLDER.test(by) || /[<>]/.test(by)) errors.push(`${where}: approved_by is missing or a placeholder`);
  if (!isRealDate(it.date || '')) errors.push(`${where}: date is missing or not YYYY-MM-DD`);
  else if (it.date > today) errors.push(`${where}: date is in the future (${it.date})`);
  return errors;
}

const todayUtc = () => new Date().toISOString().slice(0, 10);

// `integrity` errors block both modes. `config` errors belong to a deferred item's own record:
// they fail `validate` and are only warnings in `enforce`.
function inspect(doc, { root = process.cwd(), today = todayUtc() } = {}) {
  const integrity = [];
  const config = [];
  if (doc.version !== '1') integrity.push(`version must be 1 (got ${JSON.stringify(doc.version)})`);
  const seen = new Set();
  for (const it of doc.items) {
    const where = `item ${it.id || '(no id)'}`;
    if (!it.id) {
      integrity.push('an item has no id');
      continue;
    }
    if (seen.has(it.id)) integrity.push(`${where}: duplicate id`);
    seen.add(it.id);
    const deferrable = DEFERRED_IDS.includes(it.id);
    const own = deferrable ? config : integrity;
    if (!it.title) own.push(`${where}: title is required`);
    if (!KINDS.includes(it.kind)) integrity.push(`${where}: kind must be one of ${KINDS.join(', ')}`);
    else if (deferrable && it.kind === 'technical') integrity.push(`${where}: a technical item can never be deferred; this id must stay legal or document`);
    if (it.kind === 'technical') {
      if (it.status !== 'ci_verified') integrity.push(`${where}: a technical item has status ci_verified (it is proven by tests, not by a hand-written status)`);
      if (!Array.isArray(it.checks) || it.checks.length === 0) integrity.push(`${where}: technical item needs "checks" (test files)`);
      if (!Array.isArray(it.ci_steps) || it.ci_steps.length === 0) integrity.push(`${where}: technical item needs "ci_steps" (workflow commands that run them)`);
      if (hasDeferral(it)) integrity.push(`${where}: a technical item can never be deferred`);
      continue;
    }
    if (!HUMAN_STATUSES.includes(it.status)) own.push(`${where}: status must be one of ${HUMAN_STATUSES.join(', ')}`);
    if (it.date && !isRealDate(it.date)) own.push(`${where}: date must be a real YYYY-MM-DD`);
    if (!deferrable) {
      if (hasDeferral(it)) integrity.push(`${where}: this item is not in the deferred list and cannot be deferred`);
    } else if (it.status !== 'satisfied') {
      config.push(...deferralShapeErrors(it, today));
    } else {
      config.push(...evidenceErrors(it, { root, today }));
    }
  }
  for (const id of REQUIRED_IDS) {
    if (!seen.has(id)) integrity.push(`required item missing: ${id}`);
  }
  return { integrity, config };
}

function validateStructure(doc, opts) {
  const { integrity, config } = inspect(doc, opts);
  return [...integrity, ...config];
}

// ── enforcement ──────────────────────────────────────────────────────────────
function repoPathLike(s) {
  return /^(compliance|infra|docs|src|\.github)\//.test(s);
}

function workflowText(root) {
  const dir = path.join(root, '.github', 'workflows');
  if (!fs.existsSync(dir)) return '';
  return fs
    .readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('\n');
}

// Returns { errors, deferred, report }. `errors` blocks the deploy; `deferred` are the outstanding
// deferred items (warnings only); `report` classifies EVERY item.
function evaluate(doc, { root = process.cwd(), today = todayUtc() } = {}) {
  const errors = [];
  const deferred = [];
  const report = [];
  const workflows = workflowText(root);
  for (const it of doc.items) {
    const where = `item ${it.id}`;
    const add = (cls, state) => report.push({ id: it.id, kind: it.kind, class: cls, state });
    if (it.kind === 'technical') {
      const before = errors.length;
      for (const c of it.checks || []) {
        if (!fs.existsSync(path.join(root, c))) errors.push(`${where}: check file is gone: ${c}`);
      }
      for (const s of it.ci_steps || []) {
        if (!workflows.includes(s)) errors.push(`${where}: no workflow runs "${s}" any more`);
      }
      add('blocking', errors.length === before ? 'ci_verified (passing)' : 'FAILING');
      continue;
    }
    const claimed = it.status === 'satisfied';
    const problems = claimed ? evidenceErrors(it, { root, today }) : [];
    if (claimed && problems.length === 0) {
      add(DEFERRED_IDS.includes(it.id) ? 'deferred' : 'blocking', 'satisfied (evidenced)');
    } else if (DEFERRED_IDS.includes(it.id)) {
      deferred.push(it);
      let state;
      if (claimed) state = 'NOT satisfied (claim has no valid evidence)';
      else if (!isRealDate(String(it.deferred_until || ''))) state = `${it.status}, outstanding (no valid review date)`;
      else if (it.deferred_until < today) state = `${it.status}, outstanding (review date ${it.deferred_until} has passed)`;
      else state = `${it.status}, outstanding (review by ${it.deferred_until})`;
      add('deferred', state);
    } else {
      if (claimed) errors.push(...problems);
      else errors.push(`${where}: status is "${it.status}" (needs satisfied) - ${it.title}`);
      add('blocking', claimed ? 'FAILING evidence' : it.status);
    }
  }
  return { errors, deferred, report };
}

// Back-compat: the list of blocking errors.
function enforce(doc, opts) {
  return evaluate(doc, opts).errors;
}

function load(manifestPath) {
  return parse(fs.readFileSync(manifestPath, 'utf8'));
}

function main(argv) {
  const mode = argv[0];
  const manifest = path.resolve(process.cwd(), argv[1] || 'compliance/production-gate.yaml');
  if (!['validate', 'enforce'].includes(mode)) {
    console.error('usage: production-gate.cjs validate|enforce [manifest]');
    return 2;
  }
  let doc;
  try {
    doc = load(manifest);
  } catch (e) {
    console.error(`::error::production-gate: ${e.message}`);
    return 1;
  }
  const { integrity, config } = inspect(doc);
  const errors = mode === 'validate' ? [...integrity, ...config] : [...integrity];
  let result = { errors: [], deferred: [], report: [] };
  if (mode === 'enforce' && integrity.length === 0) {
    result = evaluate(doc);
    errors.push(...result.errors);
  }
  for (const r of result.report) {
    console.log(`production-gate: [${r.class.toUpperCase()}] ${r.id} (${r.kind}): ${r.state}`);
  }
  for (const it of result.deferred) {
    const raw = String(it.deferred_owner || '').trim();
    const owner = !raw || raw.toUpperCase() === 'UNASSIGNED' ? 'UNASSIGNED (assign an owner)' : raw;
    console.log(
      `::warning::production-gate: DEFERRED ${it.id} - status "${it.status}", NOT satisfied, not a deployment blocker; owner ${owner}; ` +
        `review by ${it.deferred_until || '(none)'}; reason: ${it.deferred_reason || '(none recorded)'} - follow-up is still required`,
    );
  }
  if (mode === 'enforce') {
    for (const e of config) console.log(`::warning::production-gate: CONFIGURATION ERROR (not a deployment blocker): ${e}`);
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(`::error::production-gate: ${e}`);
    console.error(
      mode === 'enforce'
        ? 'production-gate: NOT satisfied - nothing is deployed to production until every blocking item passes.'
        : 'production-gate: manifest is malformed.',
    );
    return 1;
  }
  const open = doc.items.filter((i) => i.kind !== 'technical' && i.status !== 'satisfied').length;
  console.log(`production-gate: ${mode} ok (${doc.items.length} items, ${open} open legal/compliance items outstanding)`);
  return 0;
}

module.exports = { parse, inspect, validateStructure, enforce, evaluate, main, load, REQUIRED_IDS, DEFERRED_IDS, MAX_DEFERRAL_DAYS };

if (require.main === module) process.exit(main(process.argv.slice(2)));
