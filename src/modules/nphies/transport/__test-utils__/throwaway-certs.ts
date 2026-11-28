import { execFileSync } from 'node:child_process';
import { X509Certificate, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Per-run throwaway PKI for specs (spec 020, task T069). Test code only.
 *
 * Everything is generated with the `openssl` command line into a fresh temp directory, read into memory,
 * and the directory is removed before this function returns, so no certificate or key ever stays on disk
 * and nothing is ever committed. The CA, the server and the client certificate are valid for one day and
 * carry synthetic subjects. Never import this from production code.
 */

export interface ThrowawayIdentity {
  certPem: string;
  keyPem: string;
  /** SHA-256 of the DER certificate, lowercase hex (log-safe). */
  fingerprintSha256: string;
  notBefore: Date;
  notAfter: Date;
}

export interface ThrowawayPki {
  /** Trusted CA certificate (public). */
  caCertPem: string;
  server: ThrowawayIdentity;
  client: ThrowawayIdentity;
  /** A second, unrelated CA and a server certificate it signed: for the "untrusted server" case. */
  otherCaCertPem: string;
  untrustedServer: ThrowawayIdentity;
  /** A client certificate signed by the trusted CA with the wrong subject, for binding tests. */
  clientWithSubject(cn: string): ThrowawayIdentity;
}

function run(args: string[], cwd: string): void {
  execFileSync('openssl', args, { cwd, stdio: 'pipe' });
}

function identity(
  dir: string,
  name: string,
  caName: string,
  cn: string,
  usage: 'serverAuth' | 'clientAuth',
  days = 1,
): ThrowawayIdentity {
  const ext = `${name}.ext`;
  writeFileSync(
    join(dir, ext),
    [
      'basicConstraints=CA:FALSE',
      `extendedKeyUsage=${usage}`,
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ].join('\n'),
  );
  run(
    [
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      `${name}.key`,
      '-out',
      `${name}.csr`,
      '-subj',
      `/CN=${cn}`,
    ],
    dir,
  );
  run(
    [
      'x509',
      '-req',
      '-in',
      `${name}.csr`,
      '-CA',
      `${caName}.crt`,
      '-CAkey',
      `${caName}.key`,
      '-CAcreateserial',
      '-out',
      `${name}.crt`,
      '-days',
      String(days),
      '-extfile',
      ext,
    ],
    dir,
  );
  const certPem = readFileSync(join(dir, `${name}.crt`), 'utf8');
  const keyPem = readFileSync(join(dir, `${name}.key`), 'utf8');
  const x = new X509Certificate(certPem);
  return {
    certPem,
    keyPem,
    fingerprintSha256: createHash('sha256').update(x.raw).digest('hex'),
    notBefore: new Date(x.validFrom),
    notAfter: new Date(x.validTo),
  };
}

function ca(dir: string, name: string): void {
  run(
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      `${name}.key`,
      '-out',
      `${name}.crt`,
      '-subj',
      `/CN=Throwaway ${name}`,
      '-days',
      '1',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    ],
    dir,
  );
}

export function createThrowawayPki(): ThrowawayPki {
  const dir = mkdtempSync(join(tmpdir(), 'nphies-throwaway-'));
  try {
    ca(dir, 'ca');
    ca(dir, 'otherca');
    const server = identity(dir, 'server', 'ca', 'localhost', 'serverAuth');
    const client = identity(
      dir,
      'client',
      'ca',
      'synthetic-client',
      'clientAuth',
    );
    const untrustedServer = identity(
      dir,
      'untrusted',
      'otherca',
      'localhost',
      'serverAuth',
    );
    const caCertPem = readFileSync(join(dir, 'ca.crt'), 'utf8');
    const otherCaCertPem = readFileSync(join(dir, 'otherca.crt'), 'utf8');
    // Pre-generate on demand while the directory still exists is not possible after cleanup, so issue the
    // extra client identities now and serve them from memory.
    const subjectCache = new Map<string, ThrowawayIdentity>();
    for (const cn of [
      'synthetic-other-licence',
      'synthetic-matching-licence',
    ]) {
      subjectCache.set(cn, identity(dir, `c-${cn}`, 'ca', cn, 'clientAuth'));
    }
    return {
      caCertPem,
      server,
      client,
      otherCaCertPem,
      untrustedServer,
      clientWithSubject(cn: string): ThrowawayIdentity {
        const hit = subjectCache.get(cn);
        if (!hit)
          throw new Error(
            `No throwaway identity was pre-generated for "${cn}"`,
          );
        return hit;
      },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
