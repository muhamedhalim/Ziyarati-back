/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS file loaded directly by jest */
/**
 * Prints, at the end of a run, how many suites SKIPPED themselves because Postgres / Redis was
 * missing (TST-08). Jest counts such a suite as passed, so without this a laptop run that says
 * "all green" can have tested nothing real.
 *
 * Suites record themselves through `infraUnavailable()` (test/utils/require-infra.ts), which appends
 * to the file named by JEST_INFRA_SKIP_FILE. This reporter creates that path before any test runs,
 * so it works across worker processes (console output would be lost or buffered per worker).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

class SkippedInfraReporter {
  onRunStart() {
    this.file = path.join(
      os.tmpdir(),
      `jest-infra-skips-${process.pid}-${Date.now()}.log`,
    );
    process.env.JEST_INFRA_SKIP_FILE = this.file;
    try {
      fs.writeFileSync(this.file, '');
    } catch {
      this.file = null;
    }
  }

  onRunComplete() {
    if (!this.file) return;
    let lines = [];
    try {
      lines = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
      fs.unlinkSync(this.file);
    } catch {
      return;
    }
    delete process.env.JEST_INFRA_SKIP_FILE;
    if (lines.length === 0) return;
    const unique = [...new Set(lines)];
    const out = [
      '',
      `\x1b[33m⚠ ${lines.length} suite(s) SKIPPED themselves for missing infrastructure — jest counted them as passed, but they tested nothing:\x1b[0m`,
      ...unique.map((l) => `   - ${l}`),
      '   Start Postgres/Redis, or run with REQUIRE_TESTCONTAINERS=true to make this a failure.',
      '',
    ];
    process.stderr.write(out.join('\n'));
  }

  getLastError() {}
}

module.exports = SkippedInfraReporter;
