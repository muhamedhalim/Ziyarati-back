'use strict';
// Offline guard for .github/workflows/terraform.yml. The `static` job runs `terraform init`
// in ~20 directories and the AWS provider is ~840 MB, so without a shared plugin cache the
// runner disk fills ("no space left on device"). No network, no AWS.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WORKFLOW = path.resolve(__dirname, '../../../.github/workflows/terraform.yml');

function staticJob() {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  const start = text.indexOf('\n  static:');
  const end = text.indexOf('\n  plan:');
  assert.ok(start >= 0 && end > start, 'static job not found in terraform.yml');
  return text.slice(start, end);
}

test('static job exports TF_PLUGIN_CACHE_DIR before the first terraform init', () => {
  const job = staticJob();
  const exported = job.indexOf('TF_PLUGIN_CACHE_DIR=');
  const firstInit = job.indexOf('terraform -chdir');
  assert.ok(exported >= 0, 'TF_PLUGIN_CACHE_DIR is never exported');
  assert.ok(firstInit >= 0, 'no terraform invocation found in static job');
  assert.ok(exported < firstInit, 'TF_PLUGIN_CACHE_DIR must be set before the first terraform command');
});

test('the plugin cache directory is created and written to GITHUB_ENV', () => {
  const job = staticJob();
  assert.match(job, /mkdir -p "\$RUNNER_TEMP\/tf-plugin-cache"/);
  assert.match(job, /TF_PLUGIN_CACHE_DIR=\$RUNNER_TEMP\/tf-plugin-cache" >> "\$GITHUB_ENV"/);
});

test('static job disables the setup-terraform wrapper (it never closes stdin, hanging terraform console)', () => {
  const job = staticJob();
  // Actions are pinned to a 40-char commit SHA (with a `# v3` comment); accept either form.
  assert.match(job, /uses: hashicorp\/setup-terraform@(?:v3|[0-9a-f]{40})[\s\S]*?terraform_wrapper: false/);
  assert.ok(
    job.indexOf('terraform_wrapper: false') < job.indexOf('scp-semantics.test.cjs'),
    'the wrapper must be off before the SCP semantics step runs',
  );
});

test('a push to master watches the same paths as a pull request', () => {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  const paths = (event) => {
    const m = text.match(new RegExp(`\\n  ${event}:[\\s\\S]*?\\n    paths: (\\[.*\\])`));
    assert.ok(m, `${event} trigger has no paths list`);
    return JSON.parse(m[1]).sort();
  };
  assert.deepEqual(paths('push'), paths('pull_request'));
});

test('the cache lives outside the checkout so the Trivy scan and fmt never see it', () => {
  const job = staticJob();
  assert.doesNotMatch(job, /TF_PLUGIN_CACHE_DIR=\$\{?\{?\s*github\.workspace/);
  assert.doesNotMatch(job, /TF_PLUGIN_CACHE_DIR=infra\//);
});
