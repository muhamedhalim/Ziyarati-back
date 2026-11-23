#!/usr/bin/env node
/**
 * SIA-01 verification: does any LOCAL file still hold a PRODUCTION secret value?
 *
 *   node infra/scripts/secret-fingerprint-check.cjs [--env production] [--files .env,.env.production.local]
 *
 * Reads zt/<env>/app from Secrets Manager (an operator MFA session is needed: run it in the same
 * PowerShell window as operator-session.ps1), hashes every value with SHA-256 in memory, hashes every
 * value of the local env files the same way, and prints ONE line per production key:
 *   KEY  no match            (good)
 *   KEY  MATCH in <file>     (that file holds the production value: replace it with a dev value)
 * Values and hashes are never printed or written anywhere. Exit 1 when any key matches.
 *
 * Offline test: infra/scripts/tests/secret-fingerprint-check.test.cjs (uses --secret-json-file).
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

function parseArgs(argv) {
  const out = { env: 'production', files: ['.env', '.env.production.local', '.env.local'], secretJsonFile: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--env') out.env = argv[++i];
    else if (argv[i] === '--files') out.files = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (argv[i] === '--secret-json-file') out.secretJsonFile = argv[++i];
  }
  return out;
}

/** Minimal KEY=VALUE parser (dotenv rules for quotes and comments); returns values only. */
function parseEnvFile(text) {
  const values = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[1].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    if (v.length >= 8) values.push(v); // short values (true, 3000, ar) cannot be secrets
  }
  return values;
}

const sha = (v) => crypto.createHash('sha256').update(v, 'utf8').digest('hex');

function loadProductionSecret(opts) {
  const raw = opts.secretJsonFile
    ? fs.readFileSync(opts.secretJsonFile, 'utf8')
    : execFileSync(
        'aws',
        ['secretsmanager', 'get-secret-value', '--secret-id', `zt/${opts.env}/app`, '--query', 'SecretString', '--output', 'text'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
  return JSON.parse(raw);
}

function compare(secret, files) {
  const local = new Map(); // hash -> file
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    for (const v of parseEnvFile(fs.readFileSync(f, 'utf8'))) {
      const h = sha(v);
      if (!local.has(h)) local.set(h, f);
    }
  }
  const results = [];
  for (const [key, value] of Object.entries(secret)) {
    if (typeof value !== 'string' || value.length < 8) continue;
    const where = local.get(sha(value));
    results.push({ key, match: Boolean(where), file: where ?? null });
  }
  return results.sort((a, b) => a.key.localeCompare(b.key));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let secret;
  try {
    secret = loadProductionSecret(opts);
  } catch (err) {
    process.stderr.write(`could not read zt/${opts.env}/app (operator MFA session?): ${String(err.message || err).split('\n')[0]}\n`);
    return 2;
  }
  const results = compare(secret, opts.files);
  const checked = opts.files.filter((f) => fs.existsSync(f));
  process.stdout.write(`checked ${results.length} production keys against: ${checked.map((f) => path.basename(f)).join(', ') || '(no local file found)'}\n`);
  for (const r of results) {
    process.stdout.write(`${r.key.padEnd(34)} ${r.match ? `MATCH in ${path.basename(r.file)}` : 'no match'}\n`);
  }
  const matches = results.filter((r) => r.match).length;
  process.stdout.write(matches ? `\n${matches} production value(s) found locally: replace them with development values (SIA-01).\n` : '\nno production value is present locally.\n');
  return matches ? 1 : 0;
}

module.exports = { parseEnvFile, compare };
if (require.main === module) process.exit(main());
