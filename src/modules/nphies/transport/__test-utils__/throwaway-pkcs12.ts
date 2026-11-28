import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Builds throwaway PKCS#12 containers for specs (spec 020, Phase 2 close-out, decision 4). Test code only.
 *
 * Everything goes through the `openssl` command line in a fresh temp directory that is removed before the function
 * returns; the container is returned in memory. Nothing is ever written to the repository, and the passwords are
 * synthetic values chosen by the spec. Never import this from production code.
 */
export interface Pkcs12Options {
  certPem?: string;
  keyPem?: string;
  /** Extra certificates (the CA chain), PEM. */
  chainPems?: string[];
  password: string;
  /** Old-style SHA-1 / 3DES protection (what many exported containers still use). */
  legacy?: boolean;
  /** A container with certificates only. */
  noKeys?: boolean;
}

export function makePkcs12(o: Pkcs12Options): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'nphies-p12-'));
  try {
    const args = ['pkcs12', '-export', '-out', 'bundle.p12'];
    if (o.certPem) {
      writeFileSync(join(dir, 'cert.pem'), o.certPem);
      args.push('-in', 'cert.pem');
    }
    if (o.keyPem && !o.noKeys) {
      writeFileSync(join(dir, 'key.pem'), o.keyPem);
      args.push('-inkey', 'key.pem');
    }
    if (o.noKeys) args.push('-nokeys');
    if (o.chainPems?.length) {
      writeFileSync(join(dir, 'chain.pem'), o.chainPems.join('\n'));
      args.push('-certfile', 'chain.pem');
    }
    if (o.legacy) {
      args.push(
        '-keypbe',
        'PBE-SHA1-3DES',
        '-certpbe',
        'PBE-SHA1-3DES',
        '-macalg',
        'sha1',
      );
    }
    args.push('-passout', 'env:SYNTH_P12_PASSWORD');
    execFileSync('openssl', args, {
      cwd: dir,
      stdio: 'pipe',
      env: { ...process.env, SYNTH_P12_PASSWORD: o.password },
    });
    return readFileSync(join(dir, 'bundle.p12'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A self-signed EC certificate and key (valid one day), for the "unsupported key type" case. */
export function makeEcIdentity(): { certPem: string; keyPem: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nphies-ec-'));
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        'k.pem',
        '-out',
        'c.pem',
        '-subj',
        '/CN=synthetic-ec',
        '-days',
        '1',
      ],
      { cwd: dir, stdio: 'pipe' },
    );
    return {
      certPem: readFileSync(join(dir, 'c.pem'), 'utf8'),
      keyPem: readFileSync(join(dir, 'k.pem'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
