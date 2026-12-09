/**
 * Index-usage delta between two snapshots written by
 * infra/runbooks/scripts/index-stats-snapshot.sh (database indexing audit G-02).
 *
 *   npx ts-node scripts/db/index-stats-delta.ts <older-snapshot-dir> <newer-snapshot-dir> [--min-days 30]
 *
 * Offline: reads CSV files only, never connects to a database.
 *
 * The window is INVALID (exit 2, no candidates printed) when statistics were
 * reset or the server restarted between the two snapshots, or any counter went
 * backwards: a zero delta then means nothing. Otherwise it prints every index's
 * idx_scan delta and the zero-delta, non-constraint indexes as REVIEW
 * candidates. A zero delta is evidence for a review, never a drop order.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Row = Record<string, string>;

function csv(path: string): Row[] {
  const text = readFileSync(path, 'utf8').trim();
  if (!text) return [];
  const parse = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') q = false;
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') {
        out.push(cur);
        cur = '';
      } else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const [head, ...lines] = text.split(/\r?\n/);
  const cols = parse(head);
  return lines.map((l) =>
    Object.fromEntries(parse(l).map((v, i) => [cols[i], v])),
  );
}

export function delta(olderDir: string, newerDir: string, minDays = 30) {
  const [w0] = csv(join(olderDir, 'window.csv'));
  const [w1] = csv(join(newerDir, 'window.csv'));
  const problems: string[] = [];
  if (w0.stats_reset !== w1.stats_reset)
    problems.push(
      `stats_reset changed (${w0.stats_reset} → ${w1.stats_reset})`,
    );
  if (w0.started_at !== w1.started_at)
    problems.push(`server restarted (${w0.started_at} → ${w1.started_at})`);
  const days =
    (Date.parse(w1.captured_at) - Date.parse(w0.captured_at)) / 86_400_000;
  const i0 = new Map(
    csv(join(olderDir, 'indexes.csv')).map((r) => [`${r.tbl}.${r.idx}`, r]),
  );
  const rows = csv(join(newerDir, 'indexes.csv')).map((r) => {
    const o = i0.get(`${r.tbl}.${r.idx}`);
    const d = o ? Number(r.idx_scan) - Number(o.idx_scan) : null;
    if (d !== null && d < 0)
      problems.push(`${r.tbl}.${r.idx}: idx_scan went backwards`);
    return {
      key: `${r.tbl}.${r.idx}`,
      delta: d,
      bytes: Number(r.idx_bytes),
      backsConstraint: r.backs_constraint === 't',
      uniq: r.uniq === 't',
      isNew: !o,
    };
  });
  const valid = problems.length === 0;
  const candidates = valid
    ? rows
        .filter(
          (r) => r.delta === 0 && !r.backsConstraint && !r.uniq && !r.isNew,
        )
        .sort((a, b) => b.bytes - a.bytes)
    : [];
  return {
    days,
    valid,
    problems,
    rows,
    candidates,
    longEnough: days >= minDays,
  };
}

if (require.main === module) {
  const [older, newer, ...rest] = process.argv.slice(2);
  if (!older || !newer) {
    console.error(
      'usage: index-stats-delta.ts <older-dir> <newer-dir> [--min-days N]',
    );
    process.exit(64);
  }
  const minIdx = rest.indexOf('--min-days');
  const minDays = minIdx >= 0 ? Number(rest[minIdx + 1]) : 30;
  const r = delta(older, newer, minDays);
  console.log(
    `window: ${r.days.toFixed(1)} days (minimum for removal decisions: ${minDays})`,
  );
  if (!r.valid) {
    console.error(
      `INVALID WINDOW — do not use for decisions:\n  ${r.problems.join('\n  ')}`,
    );
    process.exit(2);
  }
  console.log('index,idx_scan_delta,bytes');
  for (const x of r.rows)
    console.log(`${x.key},${x.delta ?? 'new'},${x.bytes}`);
  console.log(
    `\nREVIEW candidates (0 scans in window, no constraint, not unique): ${r.candidates.length}${r.longEnough ? '' : '  [window shorter than the minimum: informational only]'}`,
  );
  for (const c of r.candidates) console.log(`  ${c.key}  ${c.bytes} bytes`);
}
