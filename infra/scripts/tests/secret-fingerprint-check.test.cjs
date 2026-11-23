// Offline test for infra/scripts/secret-fingerprint-check.cjs (no AWS: --secret-json-file).
//   node --test infra/scripts/tests/secret-fingerprint-check.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'secret-fingerprint-check.cjs');
const { parseEnvFile } = require(SCRIPT);

function sandbox(secret, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-'));
  fs.writeFileSync(path.join(dir, 'secret.json'), JSON.stringify(secret));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

function runIn(dir, fileNames) {
  return spawnSync(process.execPath, [SCRIPT, '--secret-json-file', 'secret.json', '--files', fileNames.join(',')], {
    cwd: dir,
    encoding: 'utf8',
  });
}

const PROD_JWT = 'prod-jwt-access-secret-value-0123456789abcdef';
const PROD_CRED = 'cHJvZC1jcmVkZW50aWFscy1rZXktMzItYnl0ZXMtISE=';

test('reports a production value present in a local file, without printing it', () => {
  const dir = sandbox(
    { JWT_ACCESS_SECRET: PROD_JWT, CREDENTIALS_ENCRYPTION_KEY: PROD_CRED, METRICS_TOKEN: 'prod-metrics-token-xyz' },
    { '.env': `# dev\nJWT_ACCESS_SECRET="${PROD_JWT}"\nCREDENTIALS_ENCRYPTION_KEY=dev-only-key-not-prod-123456\n` },
  );
  const r = runIn(dir, ['.env']);
  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /JWT_ACCESS_SECRET\s+MATCH in \.env/);
  assert.match(r.stdout, /CREDENTIALS_ENCRYPTION_KEY\s+no match/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(PROD_JWT));
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(PROD_CRED.replace(/[+/=]/g, '.')));
});

test('a clean workstation exits 0', () => {
  const dir = sandbox({ JWT_ACCESS_SECRET: PROD_JWT }, { '.env': 'JWT_ACCESS_SECRET=a-development-value-that-differs\n' });
  const r = runIn(dir, ['.env', '.env.missing']);
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /no production value is present locally/);
});

test('an unreadable secret is an error (exit 2), not a silent pass', () => {
  const dir = sandbox({}, {});
  fs.writeFileSync(path.join(dir, 'secret.json'), 'not json');
  const r = runIn(dir, ['.env']);
  assert.strictEqual(r.status, 2);
});

test('the env parser handles quotes, export and inline comments, and skips short values', () => {
  assert.deepStrictEqual(
    parseEnvFile('export A="long-enough-1"\nB=\'long-enough-2\'\nC=long-enough-3 # note\nD=true\n#E=long-enough-4\n'),
    ['long-enough-1', 'long-enough-2', 'long-enough-3'],
  );
});
