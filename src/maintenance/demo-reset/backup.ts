/**
 * Pre-apply database backup for the demo reset: `pg_dump --format=custom` streamed to a file.
 *
 * No credential ever appears on a command line or in a log: the connection comes from the
 * environment the app already uses (`DATABASE_URL`), is split into PG* variables for the child
 * process only, and the password goes through `PGPASSWORD`. The dump is verified before the reset
 * may proceed: non-empty, and it must start with the custom-format magic `PGDMP`.
 *
 * `PG_DUMP_PATH` overrides the binary (a wrapper script is fine as long as it writes the dump to
 * stdout). Where no `pg_dump` exists (a bare container), the operator takes a snapshot instead and
 * passes `--backup-attested <id>`, which the report records as an attestation, not a verified file.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  createWriteStream,
  mkdirSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';

export interface BackupResult {
  kind: 'pg_dump' | 'attested';
  /** Absolute path of the dump (pg_dump) or the operator's snapshot id (attested). */
  location: string;
  bytes?: number;
  sha256?: string;
}

export type BackupFn = () => Promise<BackupResult>;

export function pgEnvFromUrl(url: string): NodeJS.ProcessEnv {
  const u = new URL(url);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PGHOST: u.hostname,
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, '')),
  };
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  const mode = u.searchParams.get('sslmode');
  if (mode) env.PGSSLMODE = mode;
  return env;
}

export function makePgDumpBackup(opts: {
  databaseUrl: string;
  dir: string;
  database: string;
  binary?: string;
}): BackupFn {
  return async () => {
    mkdirSync(opts.dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(
      opts.dir,
      `${opts.database}-before-demo-reset-${stamp}.dump`,
    );
    const out = createWriteStream(file, { mode: 0o600 });
    const bin = opts.binary ?? process.env.PG_DUMP_PATH ?? 'pg_dump';
    await new Promise<void>((resolve, reject) => {
      const child = spawn(bin, ['--format=custom', '--no-owner'], {
        env: pgEnvFromUrl(opts.databaseUrl),
        stdio: ['ignore', 'pipe', 'pipe'],
        // A .cmd/.bat wrapper (Windows) cannot be spawned without a shell; nothing user-supplied reaches it.
        shell: /\.(cmd|bat)$/i.test(bin),
      });
      let stderr = '';
      child.stderr.on(
        'data',
        (d: Buffer) => (stderr += d.toString().slice(0, 2000)),
      );
      child.stdout.pipe(out);
      child.on('error', (e) =>
        reject(new Error(`could not start pg_dump (${e.message})`)),
      );
      out.on('error', reject);
      child.on('close', (code) =>
        out.end(() =>
          code === 0
            ? resolve()
            : reject(new Error(`pg_dump exited ${code}: ${stderr.trim()}`)),
        ),
      );
    });
    const bytes = statSync(file).size;
    const head = Buffer.alloc(5);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, head, 0, 5, 0);
    } finally {
      closeSync(fd);
    }
    if (bytes < 64 || head.toString('latin1') !== 'PGDMP') {
      throw new Error(
        'the backup file is empty or not a pg_dump custom archive',
      );
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return {
      kind: 'pg_dump',
      location: file,
      bytes,
      sha256: hash.digest('hex'),
    };
  };
}
